// WhatsApp customer flow with a fake Anthropic client and no real WhatsApp: no network, no cost.
process.env.DB_PATH = "./data/wa-test.db";
process.env.AGENT_ID = "agent_test";
process.env.ENVIRONMENT_ID = "env_test";
process.env.MAIL_DOMAIN = "mail.example.test";
import fs from "node:fs";
for (const f of ["", "-wal", "-shm"]) fs.rmSync("./data/wa-test.db" + f, { force: true });

const sent: any[] = [];
let events: any[] = [];
let n = 0;
const ev = (e: any) => ({ id: "sevt_" + ++n, processed_at: new Date(Date.now() + n).toISOString(), ...e });
const fake = {
  beta: {
    sessions: {
      create: async () => ({ id: "sesn_wa", status: "idle" }),
      events: {
        send: async (_sid: string, body: any) => { sent.push(...body.events); },
        list: async function* () { for (const e of events) yield e; },
      },
    },
  },
};

const { _setClientForTests, _tickForTests } = await import("../src/agent.js");
_setClientForTests(fake);
const { app } = await import("../src/web.js");
const { q, db } = await import("../src/db.js");
const { devSent } = await import("../src/wa-api.js");
const { whenIdle, validIsraeliId } = await import("../src/whatsapp.js");
const server = app.listen(0);
const base = `http://localhost:${(server.address() as any).port}`;
const ok = (cond: boolean, msg: string) => { if (!cond) { console.error("FAIL:", msg, "\nlast WhatsApp:", devSent.slice(-3)); process.exit(1); } console.log("ok -", msg); };

const PHONE = "972541234567";
let mid = 0;
async function say(text: string, id = "wamid." + ++mid) {
  const body = { entry: [{ changes: [{ value: { contacts: [{ wa_id: PHONE }], messages: [{ from: PHONE, id, type: "text", text: { body: text } }] } }] }] };
  const r = await fetch(base + "/whatsapp/webhook", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  await whenIdle();
  return r;
}
const last = () => devSent[devSent.length - 1]?.text ?? "";
const userMsgs = () => sent.filter((e) => e.type === "user.message").map((e) => e.content[0].text as string);

// Meta's one-time webhook check
const v = await fetch(base + "/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=beshmi-verify&hub.challenge=12345");
ok((await v.text()) === "12345", "webhook verification answers Meta's challenge");
ok((await fetch(base + "/whatsapp/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=1")).status === 403, "wrong verify token refused");

ok(validIsraeliId("123456782") && !validIsraeliId("123456789"), "Israeli ID check digit");

// sign-up, starting with the problem itself
await say("סלקום חייבו אותי 300 שקל על נזק למכשיר חלופי שהחזרתי תקין");
ok(last().includes("מה השם המלא שלך"), "new customer is welcomed and asked for a name");
ok(!!q.userByWa.get(PHONE)!.wa_draft, "the problem is kept for after sign-up");
await say("שלמה כהן");
ok(last().includes("תעודת הזהות"), "asks for ID");
await say("123");
ok(last().includes("לא נראה כמו תעודת זהות"), "rejects an invalid ID");
await say("123456782");
ok(last().includes("העתק במייל"), "asks for optional email");
await say("דלג");
ok(last().includes("מאשר"), "asks for consent");
await say("אולי");
ok(last().includes("צריך את האישור"), "no case without consent");
ok(!db.prepare("SELECT id FROM cases").get(), "nothing opened yet");
await say("מאשר");
const c = db.prepare("SELECT * FROM cases").get() as any;
ok(!!c && c.session_id === "sesn_wa", "consent opens a case from the saved problem");
ok(last().includes("פתחתי תיק"), "customer told the case started");
const brief = userMsgs()[0];
ok(brief.includes("שלמה כהן") && brief.includes("054-1234567") && brief.includes("123456782"), "agent brief has name, local phone and ID");

// the agent asks a question: it reaches WhatsApp, and the turn's closing message is not sent twice
events = [
  ev({ type: "session.status_running" }),
  ev({ type: "agent.custom_tool_use", name: "ask_user", input: { question: "מה מספר הפנייה שקיבלת מסלקום?" } }),
  ev({ type: "agent.message", content: [{ type: "text", text: "שאלתי אותך על מספר הפנייה." }] }),
  ev({ type: "session.status_idle", stop_reason: { type: "end_turn" } }),
];
const before = devSent.length;
await _tickForTests();
ok(devSent.slice(before).some((m) => m.text.includes("מה מספר הפנייה")), "agent's question sent on WhatsApp");
ok(!devSent.slice(before).some((m) => m.text.includes("שאלתי אותך")), "no duplicate end-of-turn message after a question");

await say("מספר פנייה 55512");
ok(userMsgs().some((t) => t.startsWith("[תשובת הלקוח]") && t.includes("55512")), "answer forwarded to the agent");
ok(q.caseById.get(c.id)!.question === null, "question cleared");

// a normal turn: the closing update goes to WhatsApp
events.push(
  ev({ type: "session.status_running" }),
  ev({ type: "agent.custom_tool_use", name: "send_email", input: { to: "pniyot@cellcom.test", to_name: "פניות הציבור", source: "https://cellcom.test", subject: "ערעור", body: "שלום" } }),
  ev({ type: "agent.message", content: [{ type: "text", text: "בודק..." }] }),
  ev({ type: "agent.message", content: [{ type: "text", text: "שלחתי מייל לפניות הציבור של סלקום. אעדכן כשיענו." }] }),
  ev({ type: "session.status_idle", stop_reason: { type: "end_turn" } }),
);
const b2 = devSent.length;
await _tickForTests();
const turn = devSent.slice(b2).map((m) => m.text);
ok(turn.length === 1 && turn[0].includes("שלחתי מייל לפניות הציבור"), "only the last message of the turn is sent");
ok(q.messagesByCase.all(c.id).some((m) => m.kind === "out_email"), "email sent even though the customer has no email address");

// same webhook delivered twice
const b3 = userMsgs().length;
await say("עוד פרט: השליח היה ב-3 בדצמבר", "wamid.dup");
await say("עוד פרט: השליח היה ב-3 בדצמבר", "wamid.dup");
ok(userMsgs().length === b3 + 1 && userMsgs().at(-1)!.startsWith("[הודעה מהלקוח]"), "duplicate delivery handled once, extra info goes to agent");

// more than 24 hours later: update waits in the outbox until the customer writes
db.prepare("UPDATE users SET wa_last_in = ?").run(Date.now() - 30 * 3600e3);
events.push(
  ev({ type: "session.status_running" }),
  ev({ type: "agent.message", content: [{ type: "text", text: "סלקום ענו: החיוב בוטל." }] }),
  ev({ type: "session.status_idle", stop_reason: { type: "end_turn" } }),
);
const b4 = devSent.length;
await _tickForTests();
ok(devSent.length === b4, "outside 24 hours nothing is sent directly");
ok((db.prepare("SELECT COUNT(*) AS n FROM wa_outbox WHERE sent = 0").get() as any).n === 1, "update queued");
await say("סטטוס");
const after = devSent.slice(b4).map((m) => m.text);
ok(after[0].includes("החיוב בוטל") && after[1].includes("📁"), "queued update delivered first, then the status");

// closing the case (the agent wakes up because the company answered by email)
db.prepare("UPDATE cases SET active = 1").run();
events.push(
  ev({ type: "session.status_running" }),
  ev({ type: "agent.custom_tool_use", name: "close_case", input: { outcome: "resolved", summary: "החיוב של 300 ₪ בוטל." } }),
  ev({ type: "agent.message", content: [{ type: "text", text: "סגרתי את התיק." }] }),
  ev({ type: "session.status_idle", stop_reason: { type: "end_turn" } }),
);
const b5 = devSent.length;
await _tickForTests();
const closing = devSent.slice(b5).map((m) => m.text);
ok(closing.length === 1 && closing[0].includes("נפתר") && closing[0].includes("300"), "customer told the outcome once");

// with no open case, a new message opens a new case
await say("גם בזק חייבו אותי פעמיים על אינטרנט בנובמבר");
ok((db.prepare("SELECT COUNT(*) AS n FROM cases").get() as any).n === 2, "new problem opens a second case");

server.close();
for (const f of ["", "-wal", "-shm"]) fs.rmSync("./data/wa-test.db" + f, { force: true });
console.log("\nall good");
process.exit(0);
