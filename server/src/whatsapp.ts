// The customer side on WhatsApp: Meta calls our webhook with each incoming message,
// we sign the customer up (name, ID, optional email, consent), open cases from what they write,
// and pass their answers and news to the case's agent. Updates go back through wa-api.ts.
import crypto from "node:crypto";
import express, { Request, Response } from "express";
import { config, waEnabled } from "./config.js";
import { addMessage, db, q, updateCase, updateUser, User } from "./db.js";
import { createCase, STATUS_LABEL, tellAgent } from "./agent.js";
import { flushOutbox, markRead, reply } from "./wa-api.js";

export const whatsappRouter = express.Router();

/* ---------------- texts ---------------- */

const T = {
  welcome:
    "שלום! אני *בשמי* 👋\nאני פונה לחברות בשמך עד שהבעיה נפתרת: מוצא לאן פונים, שולח, עוקב אחרי התשובות, שולח תזכורות ומסלים אם צריך. את כל העדכונים תקבל/י כאן.\n\nלפני שמתחילים, כמה פרטים שהחברות מבקשות כדי לזהות אותך (פעם אחת בלבד).\n\nמה השם המלא שלך?",
  askId: (name: string) =>
    `נעים מאוד, ${name}.\nמה מספר תעודת הזהות שלך? (9 ספרות)\nהחברות מבקשות אותו כדי לזהות אותך. אמסור אותו רק לכתובת רשמית של החברה או של גוף פיקוח.\nאם את/ה לא רוצה למסור, כתוב/כתבי *דלג*.`,
  badId: "המספר לא נראה כמו תעודת זהות תקינה. נסה/י שוב (9 ספרות), או כתוב/כתבי *דלג*.",
  askEmail: "רוצה לקבל העתק במייל מכל פנייה שאני שולח בשמך? כתוב/כתבי את כתובת המייל, או *דלג*.",
  badEmail: "הכתובת לא נראית תקינה. נסה/י שוב, או כתוב/כתבי *דלג*.",
  consent: (u: User) =>
    `כמעט סיימנו. כך אני עובד:\n• אפנה לחברות במייל בשמך (${u.name}${u.id_number ? ", ת.ז. " + u.id_number : ""}), ואגיד שאני פונה בהרשאתך.\n• אעדכן אותך כאן בכל שלב.\n• לא אתחייב בשמך לתשלום, לוויתור או לפשרה בלי לשאול אותך קודם.\n\nכדי לאשר שאני רשאי לפנות בשמך, כתוב/כתבי *מאשר*.`,
  needConsent: "כדי שאוכל לפנות בשמך צריך את האישור שלך. כתוב/כתבי *מאשר*.",
  ready: "מעולה, הכל מוכן ✅\nעכשיו ספר/י לי במה לטפל: מול איזו חברה, מה קרה ומה היית רוצה שיקרה.",
  tooShort: "ספר/י לי קצת יותר: מול איזו חברה, מה קרה ומה היית רוצה שיקרה.",
  started: "קיבלתי ✅ פתחתי תיק ואני מתחיל לטפל. אם יחסר לי פרט אשאל אותך כאן, ואעדכן בכל שלב.",
  forwarded: "קיבלתי, העברתי לסוכן 👍",
  textOnly: "כרגע אני מבין רק הודעות כתובות. אפשר לכתוב לי את זה במילים?",
  help:
    "*מה אפשר לכתוב לי:*\n• *פנייה חדשה*: לפתוח תיק נוסף\n• *סטטוס*: מה קורה בתיקים שלך\n• *עדכון פרטים*: לשנות שם, ת.ז. או מייל\n\nכל הודעה אחרת מגיעה לסוכן של התיק הפתוח האחרון.",
  newCase: "בשמחה. ספר/י לי במה לטפל: מול איזו חברה, מה קרה ומה היית רוצה שיקרה.",
  noCases: "אין לך תיקים פתוחים כרגע. ספר/י לי במה לטפל ואפתח תיק.",
};

/* ---------------- helpers ---------------- */

/** Israeli ID check digit (Luhn-like). */
export function validIsraeliId(raw: string): boolean {
  const d = raw.replace(/\D/g, "");
  if (d.length < 5 || d.length > 9) return false;
  const id = d.padStart(9, "0");
  let sum = 0;
  for (let i = 0; i < 9; i++) {
    let n = Number(id[i]) * ((i % 2) + 1);
    if (n > 9) n -= 9;
    sum += n;
  }
  return sum % 10 === 0;
}

const isSkip = (t: string) => /^(דלג|לא|אין|skip)$/i.test(t.trim());
const isYes = (t: string) => /^(מאשר|מאשרת|מאשרים|כן|אישור|אני מאשר|אני מאשרת)[.!\s]*$/i.test(t.trim());
const norm = (t: string) => t.trim().replace(/[.!?\s]+$/, "");

/** 972541234567 -> 054-1234567 (what Israeli companies expect). */
function localPhone(waId: string) {
  if (!waId.startsWith("972")) return "+" + waId;
  const local = "0" + waId.slice(3);
  return local.length === 10 ? `${local.slice(0, 3)}-${local.slice(3)}` : local;
}

function getOrCreateUser(waId: string): User {
  const existing = q.userByWa.get(waId);
  if (existing) return existing;
  db.prepare("INSERT INTO users (email, phone, wa_id, wa_state, created_at) VALUES (?, ?, ?, 'name', ?)").run(
    `wa-${waId}@whatsapp.invalid`,
    localPhone(waId),
    waId,
    Date.now(),
  );
  return q.userByWa.get(waId)!;
}

async function openCase(u: User, story: string) {
  updateUser(u.id, { wa_state: "ready", wa_draft: null });
  await reply(u, T.started);
  await createCase(q.userById.get(u.id)!, story);
}

function statusText(u: User) {
  const open = q.openCasesByUser.all(u.id);
  if (!open.length) return T.noCases;
  return open
    .map((c) => `📁 *${c.company || c.title || "תיק חדש"}*\n${STATUS_LABEL[c.status] || c.status}${c.summary ? "\n" + c.summary : ""}${c.question ? "\n❓ מחכה לתשובה שלך: " + c.question : ""}`)
    .join("\n\n");
}

/* ---------------- the conversation ---------------- */

/** Handles one incoming message. `text` is null for photos, voice notes and other non-text messages. */
export async function handleIncoming(waId: string, text: string | null) {
  const allowed = config.whatsapp.allowedPhones;
  if (allowed.length && !allowed.includes(waId)) return; // testing phase: ignore other numbers
  const isNew = !q.userByWa.get(waId);
  let u = getOrCreateUser(waId);
  updateUser(u.id, { wa_last_in: Date.now() });
  u = q.userById.get(u.id)!;
  await flushOutbox(u); // updates that waited for the 24-hour window

  if (text === null) return reply(u, T.textOnly);
  const t = text.trim().slice(0, 4000);
  if (!t) return;

  if (isNew) {
    if (t.length >= 25) updateUser(u.id, { wa_draft: t }); // they already described the problem; keep it for after sign-up
    return reply(u, T.welcome);
  }

  switch (u.wa_state) {
    case "name": {
      if (t.length < 2 || t.length > 60) return reply(u, "מה השם המלא שלך?");
      if (!u.wa_draft && t.length >= 25) {
        updateUser(u.id, { wa_draft: t });
        return reply(u, "שמרתי את מה שכתבת ונחזור לזה מיד. קודם, מה השם המלא שלך?");
      }
      updateUser(u.id, { name: t, wa_state: "id" });
      return reply(u, T.askId(t));
    }
    case "id": {
      if (isSkip(t)) {
        updateUser(u.id, { id_number: "", wa_state: "email" });
        return reply(u, T.askEmail);
      }
      if (!validIsraeliId(t)) return reply(u, T.badId);
      updateUser(u.id, { id_number: t.replace(/\D/g, "").padStart(9, "0"), wa_state: "email" });
      return reply(u, T.askEmail);
    }
    case "email": {
      if (isSkip(t)) updateUser(u.id, { cc_email: null, wa_state: "consent" });
      else if (/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(t)) updateUser(u.id, { cc_email: t.toLowerCase(), wa_state: "consent" });
      else return reply(u, T.badEmail);
      return reply(u, T.consent(q.userById.get(u.id)!));
    }
    case "consent": {
      if (!isYes(t)) return reply(u, T.needConsent);
      updateUser(u.id, { consent_at: Date.now(), wa_state: "ready" });
      u = q.userById.get(u.id)!;
      if (u.wa_draft && !q.openCasesByUser.all(u.id).length) return openCase(u, u.wa_draft);
      updateUser(u.id, { wa_draft: null });
      return reply(u, T.ready);
    }
  }

  // Signed up. Commands first.
  const cmd = norm(t);
  if (/^(תפריט|עזרה|help|\?)$/i.test(cmd)) return reply(u, T.help);
  if (/^(סטטוס|מצב|מה המצב)$/.test(cmd)) return reply(u, statusText(u));
  if (/^(פנייה חדשה|פניה חדשה|תיק חדש)$/.test(cmd)) {
    updateUser(u.id, { wa_state: "new_case" });
    return reply(u, T.newCase);
  }
  if (/^(עדכון פרטים|שינוי פרטים)$/.test(cmd)) {
    updateUser(u.id, { wa_state: "name" });
    return reply(u, "בסדר. מה השם המלא שלך?");
  }

  const open = q.openCasesByUser.all(u.id);
  if (u.wa_state === "new_case" || !open.length) {
    if (t.length < 15) return reply(u, open.length ? T.newCase : T.tooShort);
    return openCase(u, t);
  }

  // Anything else goes to the most recently active open case.
  const c = open[0];
  addMessage(c.id, "user", t);
  if (c.question) {
    updateCase(c.id, { question: null, status: "negotiating" });
    tellAgent(c.id, `[תשובת הלקוח] (בוואטסאפ) ${t}`);
  } else {
    tellAgent(c.id, `[הודעה מהלקוח] (בוואטסאפ) ${t}`);
    await reply(u, T.forwarded);
  }
}

/* ---------------- webhook ---------------- */

type WaMessage = { from: string; id: string; type: string; text?: { body?: string }; button?: { text?: string }; interactive?: { button_reply?: { title?: string }; list_reply?: { title?: string } } };

function messageText(m: WaMessage): string | null {
  if (m.type === "text") return m.text?.body ?? "";
  if (m.type === "button") return m.button?.text ?? "";
  if (m.type === "interactive") return m.interactive?.button_reply?.title ?? m.interactive?.list_reply?.title ?? "";
  return null;
}

function validSignature(req: Request): boolean {
  const secret = config.whatsapp.appSecret;
  if (!secret) return !waEnabled; // unsigned calls are accepted only in development
  const sig = String(req.headers["x-hub-signature-256"] || "");
  const expected = "sha256=" + crypto.createHmac("sha256", secret).update(req.body as Buffer).digest("hex");
  return sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
}

// Messages are handled one at a time, in the order they arrived.
let chain: Promise<unknown> = Promise.resolve();
export function whenIdle() {
  return chain;
}

// Meta checks the webhook once when it is set up.
whatsappRouter.get("/webhook", (req: Request, res: Response) => {
  if (req.query["hub.mode"] === "subscribe" && req.query["hub.verify_token"] === config.whatsapp.verifyToken) {
    return res.status(200).send(String(req.query["hub.challenge"] ?? ""));
  }
  res.status(403).end();
});

whatsappRouter.post("/webhook", express.raw({ type: "*/*", limit: "2mb" }), (req: Request, res: Response) => {
  if (!validSignature(req)) return res.status(401).end();
  res.status(200).end(); // answer at once so Meta does not resend
  let body: any;
  try {
    body = JSON.parse((req.body as Buffer).toString("utf8"));
  } catch {
    return;
  }
  for (const entry of body?.entry ?? []) {
    for (const change of entry?.changes ?? []) {
      for (const m of (change?.value?.messages ?? []) as WaMessage[]) {
        if (!m?.id || !m.from) continue;
        if (db.prepare("SELECT id FROM wa_seen WHERE id = ?").get(m.id)) continue; // Meta can deliver twice
        db.prepare("INSERT OR IGNORE INTO wa_seen (id, at) VALUES (?, ?)").run(m.id, Date.now());
        chain = chain
          .then(async () => {
            await markRead(m.id);
            await handleIncoming(m.from, messageText(m));
          })
          .catch((e) => console.error("WhatsApp message failed:", e));
      }
    }
  }
});
