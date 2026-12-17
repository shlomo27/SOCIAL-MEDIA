// Runs cases on Claude Managed Agents: starts a session per case, feeds it news
// (incoming email, follow-up times, the customer's answers) and carries out its custom tools.
import Anthropic from "@anthropic-ai/sdk";
import crypto from "node:crypto";
import { config } from "./config.js";
import { addMessage, Case, copyAddress, db, q, updateCase, User } from "./db.js";
import { caseAddress, sendEmail } from "./email.js";
import { sendToCustomer } from "./wa-api.js";

let client = new Anthropic();
/** For tests only: replace the API client with a fake. */
export function _setClientForTests(c: unknown) {
  client = c as Anthropic;
}
const DAY = 864e5;

export const STATUS_LABEL: Record<string, string> = {
  starting: "מתחיל לטפל",
  researching: "מחפש לאן לפנות",
  waiting_company: "נשלח, ממתין לתשובת החברה",
  needs_user: "צריך אותך",
  awaiting_approval: "ממתין לאישור שלך לשליחה",
  negotiating: "בהתכתבות עם החברה",
  escalated: "הועבר לדרג גבוה יותר",
  complaint_ready: "תלונה מוכנה להגשה",
  resolved: "נפתר",
  partially_resolved: "נפתר חלקית",
  not_resolved: "נסגר בלי פתרון",
  error: "תקלה, בטיפול",
};
const CLOSED = new Set(["resolved", "partially_resolved", "not_resolved"]);

function today() {
  return new Date().toLocaleDateString("he-IL", { timeZone: "Asia/Jerusalem", day: "numeric", month: "long", year: "numeric" });
}

/** Queue a message for the case's agent. It is delivered on the next poll (or right away if possible). */
export function tellAgent(caseId: string, text: string) {
  q.queueForAgent.run(caseId, text, Date.now());
  updateCase(caseId, { active: 1 });
  void flushInbox(caseId);
}

async function flushInbox(caseId: string) {
  const c = q.caseById.get(caseId);
  if (!c?.session_id) return;
  for (const m of q.unsentForCase.all(caseId)) {
    try {
      await client.beta.sessions.events.send(c.session_id, {
        events: [{ type: "user.message", content: [{ type: "text", text: m.text }] }],
      });
      q.markSent.run(m.id);
    } catch (e) {
      // Most often the session is waiting on a tool result (e.g. an approval). Retry on the next poll.
      return;
    }
  }
}

/** Opens a case for the customer and starts its agent. Returns the case id. */
export async function createCase(user: User, story: string, approveEach = false): Promise<string> {
  const id = crypto.randomBytes(6).toString("hex");
  const now = Date.now();
  db.prepare("INSERT INTO cases (id, user_id, story, approve_each, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, user.id, story, approveEach ? 1 : 0, now, now);
  addMessage(id, "user", story);
  try {
    await startCase(q.caseById.get(id)!, user);
  } catch (e) {
    console.error(e);
    updateCase(id, { status: "error", summary: "לא הצלחנו להפעיל את הסוכן. נסו שוב מאוחר יותר." });
  }
  return id;
}

export async function startCase(c: Case, user: User) {
  if (!config.agentId || !config.environmentId) throw new Error("AGENT_ID / ENVIRONMENT_ID are not set. The server sets them up on start (see src/setup.ts).");
  const session = await client.beta.sessions.create({
    agent: config.agentId,
    environment_id: config.environmentId,
    title: `case ${c.id}`,
    budget: { type: "limit", max_list_cost: { amount: config.caseBudgetCents, currency: "USD" } },
  });
  updateCase(c.id, { session_id: session.id, status: "researching", active: 1 });
  const brief = `תיק חדש. התאריך היום: ${today()}.

פרטי הלקוח (מותר להשתמש בהם לזיהוי מול החברה):
- שם מלא: ${user.name}
- טלפון: ${user.phone || "לא נמסר"}
- תעודת זהות: ${user.id_number || "לא נמסרה"}

תיאור הבעיה במילים של הלקוח:
"""${c.story}"""

התחל לטפל: מצא את ערוצי הפנייה הרשמיים, פנה, קבע מעקב ועדכן סטטוס.`;
  tellAgent(c.id, brief);
}

/* ---------------- tools ---------------- */

type ToolInput = Record<string, unknown>;
const s = (v: unknown) => (typeof v === "string" ? v : v == null ? "" : String(v));

async function toolResult(sessionId: string, toolUseId: string, text: string, isError = false) {
  await client.beta.sessions.events.send(sessionId, {
    events: [{ type: "user.custom_tool_result", custom_tool_use_id: toolUseId, content: [{ type: "text", text }], is_error: isError }],
  });
}

/** A short name for the case, used when a WhatsApp customer has more than one open case. */
function caseLabel(c: Case) {
  const open = q.openCasesByUser.all(c.user_id);
  if (open.length < 2) return "";
  return `📁 ${c.company || c.title || "תיק " + c.id}\n`;
}

/** Tells the customer something: on WhatsApp if they use it, otherwise by email. */
async function notifyUser(c: Case, subject: string, text: string, waText?: string) {
  const user = q.userById.get(c.user_id);
  if (!user) return;
  if (user.wa_id) {
    db.prepare("UPDATE cases SET wa_notified = 1 WHERE id = ?").run(c.id);
    await sendToCustomer(user, caseLabel(c) + (waText ?? text), c.company || c.title);
    return;
  }
  if (!copyAddress(user)) return;
  try {
    await sendEmail({
      from: `בשמי <${caseAddress(c.id)}>`,
      to: copyAddress(user)!,
      subject,
      text: `${text}\n\nלצפייה בתיק: ${config.baseUrl}/case/${c.id}\nאפשר גם להשיב למייל הזה, והתשובה תגיע לסוכן.`,
    });
  } catch (e) {
    console.error("notifyUser failed", e);
  }
}

function emailFooter(user: User) {
  return `\n\n—\nפנייה זו נשלחה באמצעות שירות "בשמי" בשם ${user.name} ובהרשאתו/ה. ${user.name} מקבל/ת העתק, ותשובות לכתובת זו מגיעות לטיפול בפנייה.`;
}

/** Actually sends an email the agent asked for. Returns the text for the tool result. */
async function doSendEmail(c: Case, input: ToolInput): Promise<{ text: string; isError: boolean }> {
  const user = q.userById.get(c.user_id)!;
  const to = s(input.to).trim();
  if (!/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/.test(to)) return { text: `כתובת לא תקינה: ${to}`, isError: true };
  if (to.toLowerCase().endsWith("@" + config.mailDomain.toLowerCase())) return { text: "אי אפשר לשלוח לכתובת של המערכת עצמה.", isError: true };
  const sentToday = q.sentEmailsSince.get(c.id, Date.now() - DAY)?.n ?? 0;
  if (sentToday >= config.maxEmailsPerCasePerDay) {
    return { text: `הגעת למגבלה של ${config.maxEmailsPerCasePerDay} מיילים ביממה בתיק הזה. קבע מעקב ונסה מחר.`, isError: true };
  }
  const subject = s(input.subject).slice(0, 200);
  const body = s(input.body) + emailFooter(user);
  try {
    await sendEmail({
      from: `${user.name} באמצעות בשמי <${caseAddress(c.id)}>`,
      to,
      cc: copyAddress(user) || undefined,
      replyTo: caseAddress(c.id),
      subject,
      text: body,
    });
  } catch (e) {
    return { text: `השליחה נכשלה: ${(e as Error).message}`, isError: true };
  }
  addMessage(c.id, "out_email", body, `${s(input.to_name)} <${to}>`, subject);
  if (s(input.source)) addMessage(c.id, "system", `מקור הכתובת ${to}: ${s(input.source)}`);
  return { text: `המייל נשלח ל-${to}. תשובות יגיעו אליך כהודעת [מייל נכנס].`, isError: false };
}

async function handleTool(c: Case, toolUseId: string, name: string, input: ToolInput) {
  const sid = c.session_id!;
  switch (name) {
    case "send_email": {
      if (c.approve_each) {
        q.addPending.run(c.id, toolUseId, name, JSON.stringify(input), Date.now());
        updateCase(c.id, { status: "awaiting_approval" });
        await notifyUser(c, "בשמי: מייל ממתין לאישור שלך", `הסוכן הכין מייל אל ${s(input.to_name)} (${s(input.to)}).\nנושא: ${s(input.subject)}\n\nאשר או ערוך אותו בדף התיק.`);
        return; // the result is sent once the customer decides
      }
      const r = await doSendEmail(c, input);
      return toolResult(sid, toolUseId, r.text, r.isError);
    }
    case "ask_user": {
      const question = s(input.question);
      updateCase(c.id, { question, status: "needs_user" });
      addMessage(c.id, "agent", question, null, "שאלה אליך");
      await notifyUser(c, "בשמי: צריך ממך משהו קטן", question, `❓ ${question}`);
      return toolResult(sid, toolUseId, "השאלה נשלחה ללקוח. התשובה תגיע בהודעה שמתחילה ב-[תשובת הלקוח]. סיים את התור עכשיו.");
    }
    case "schedule_followup": {
      const days = Math.min(60, Math.max(0.5, Number(input.days) || 3));
      updateCase(c.id, { followup_at: Date.now() + days * DAY, followup_reason: s(input.reason) });
      return toolResult(sid, toolUseId, `נקבע מעקב בעוד ${days} ימים.`);
    }
    case "set_status": {
      const fields: Partial<Case> = { summary: s(input.summary) };
      if (STATUS_LABEL[s(input.status)]) fields.status = s(input.status);
      if (input.title) fields.title = s(input.title).slice(0, 80);
      if (input.company) fields.company = s(input.company).slice(0, 80);
      updateCase(c.id, fields);
      return toolResult(sid, toolUseId, "עודכן.");
    }
    case "prepare_complaint": {
      const complaint = JSON.stringify({ regulator: s(input.regulator), how: s(input.how_to_submit), text: s(input.text) });
      updateCase(c.id, { complaint, status: "complaint_ready" });
      addMessage(c.id, "agent", `הכנתי תלונה ל${s(input.regulator)}. היא מחכה לך בדף התיק עם הוראות הגשה.`);
      await notifyUser(
        c,
        `בשמי: תלונה ל${s(input.regulator)} מוכנה להגשה`,
        `החברה לא פתרה את הבעיה, ולכן הכנתי תלונה ל${s(input.regulator)}.\nההגשה דורשת הזדהות שלך, ולכן צריך שתגיש/י אותה בעצמך. הטקסט וההוראות מחכים בדף התיק.`,
        `📝 החברה לא פתרה את הבעיה, ולכן הכנתי תלונה ל${s(input.regulator)}. ההגשה דורשת הזדהות שלך, אז צריך שתגיש/י אותה בעצמך.\n\n*איך מגישים:*\n${s(input.how_to_submit)}\n\n*נוסח התלונה להעתקה:*\n${s(input.text)}\n\nכשהגשת, כתוב/כתבי לי כאן ואמשיך לעקוב.`,
      );
      return toolResult(sid, toolUseId, "התלונה נשמרה והלקוח קיבל הודעה. אם הלקוח יעדכן שהגיש, המשך לעקוב.");
    }
    case "close_case": {
      const outcome = ["resolved", "partially_resolved", "not_resolved"].includes(s(input.outcome)) ? s(input.outcome) : "resolved";
      updateCase(c.id, { status: outcome, summary: s(input.summary), followup_at: null, question: null });
      await notifyUser(c, `בשמי: ${STATUS_LABEL[outcome]}`, s(input.summary), `${outcome === "resolved" ? "✅" : "ℹ️"} *${STATUS_LABEL[outcome]}*\n${s(input.summary)}`);
      return toolResult(sid, toolUseId, "התיק נסגר.");
    }
    default:
      return toolResult(sid, toolUseId, `כלי לא מוכר: ${name}`, true);
  }
}

/** Called from the web page when the customer approves, edits or rejects a drafted email. */
export async function decidePending(pendingId: number, approve: boolean, edited?: { subject?: string; body?: string }) {
  const p = q.pendingById.get(pendingId);
  if (!p || p.state !== "awaiting") return;
  const c = q.caseById.get(p.case_id)!;
  const input = JSON.parse(p.input) as ToolInput;
  if (edited?.subject) input.subject = edited.subject;
  if (edited?.body) input.body = edited.body;
  if (!approve) {
    q.setPendingState.run("done", JSON.stringify(input), p.id);
    updateCase(c.id, { status: "negotiating", active: 1 });
    await toolResult(c.session_id!, p.tool_use_id, "הלקוח לא אישר את המייל הזה ולא נשלח דבר. אם הוא כתב סיבה היא תגיע בהודעה נפרדת.");
    return;
  }
  const r = await doSendEmail(c, input);
  q.setPendingState.run("done", JSON.stringify(input), p.id);
  updateCase(c.id, { status: "waiting_company", active: 1 });
  await toolResult(c.session_id!, p.tool_use_id, (edited?.body || edited?.subject ? "הלקוח ערך את המייל לפני השליחה. " : "") + r.text, r.isError);
}

/* ---------------- polling loop ---------------- */

function textOf(content: unknown): string {
  if (!Array.isArray(content)) return "";
  return content.map((b: any) => (b?.type === "text" ? b.text : "")).join("").trim();
}

/** At the end of the agent's turn, WhatsApp customers get its update, unless they were already told something this turn. */
async function sendTurnUpdate(caseId: string) {
  const c = q.caseById.get(caseId)!;
  const user = q.userById.get(c.user_id)!;
  db.prepare("UPDATE cases SET wa_update = NULL, wa_notified = 0 WHERE id = ?").run(caseId);
  if (!user.wa_id || c.wa_notified || !c.wa_update) return;
  await sendToCustomer(user, caseLabel(c) + c.wa_update, c.company || c.title);
}

async function pollCase(c: Case) {
  const sid = c.session_id!;
  await flushInbox(c.id);
  let lastTs = c.cursor_ts;
  let idleEndTurn = false;
  const params = lastTs ? { "created_at[gte]": lastTs } : {};
  for await (const ev of client.beta.sessions.events.list(sid, params)) {
    const e = ev as any;
    if (e.processed_at) lastTs = e.processed_at;
    if (!e.id || q.isProcessed.get(e.id)) {
      if (e.type === "session.status_idle") idleEndTurn = e.stop_reason?.type === "end_turn";
      if (e.type === "session.status_running") idleEndTurn = false;
      continue;
    }
    switch (e.type) {
      case "agent.message": {
        const t = textOf(e.content);
        if (t) {
          addMessage(c.id, "agent", t);
          db.prepare("UPDATE cases SET wa_update = ? WHERE id = ?").run(t, c.id); // the last one in a turn is the update for the customer
        }
        break;
      }
      case "agent.custom_tool_use":
        await handleTool(q.caseById.get(c.id)!, e.id, e.name, e.input || {});
        break;
      case "session.error":
        console.error(`case ${c.id} session error`, e);
        break;
      case "session.status_running":
        idleEndTurn = false;
        db.prepare("UPDATE cases SET wa_update = NULL, wa_notified = 0 WHERE id = ?").run(c.id);
        break;
      case "session.status_idle":
        idleEndTurn = e.stop_reason?.type === "end_turn";
        if (idleEndTurn) await sendTurnUpdate(c.id);
        if (e.stop_reason?.type === "budget_reached") {
          updateCase(c.id, { status: "error", summary: "התיק הגיע לתקרת העלות שהוגדרה. צריך להגדיל את התקרה כדי להמשיך." });
        }
        break;
      case "session.status_terminated":
        updateCase(c.id, { active: 0 });
        break;
    }
    q.markProcessed.run(e.id, c.id);
  }
  const fresh = q.caseById.get(c.id)!;
  const fields: Partial<Case> = { cursor_ts: lastTs };
  const unsent = q.unsentForCase.all(c.id).length;
  const waiting = q.pendingByCase.all(c.id).some((p) => p.state === "awaiting");
  if (idleEndTurn && !unsent && !waiting) fields.active = 0; // nothing to do until new mail, an answer or a follow-up
  if (CLOSED.has(fresh.status) && idleEndTurn) fields.active = 0;
  db.prepare("UPDATE cases SET cursor_ts = ?, active = ? WHERE id = ?").run(fields.cursor_ts ?? null, fields.active ?? fresh.active, c.id);
}

async function tick() {
  const now = Date.now();
  for (const c of q.dueFollowups.all(now)) {
    updateCase(c.id, { followup_at: null });
    if (CLOSED.has(c.status)) continue;
    tellAgent(c.id, `[מעקב] הגיע מועד המעקב שקבעת: ${c.followup_reason || ""}\nכל מייל שמגיע לתיק מועבר אליך מיד, כך שאם לא קיבלת הודעת [מייל נכנס] מאז, לא הגיעה תשובה. החלט מה הצעד הבא.`);
  }
  for (const { case_id } of q.casesWithUnsent.all()) updateCase(case_id, { active: 1 });
  for (const c of q.activeCases.all()) {
    try {
      await pollCase(c);
    } catch (e) {
      console.error(`poll failed for case ${c.id}:`, (e as Error).message);
    }
  }
}

export const _tickForTests = tick;

let running = false;
export function startWorker() {
  setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await tick();
    } finally {
      running = false;
    }
  }, config.pollSeconds * 1000);
}
