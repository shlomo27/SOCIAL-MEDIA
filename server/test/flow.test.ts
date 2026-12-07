// End-to-end test with a fake Anthropic client: no network, no cost.
process.env.DB_PATH = "./data/test.db";
process.env.AGENT_ID = "agent_test";
process.env.ENVIRONMENT_ID = "env_test";
process.env.MAIL_DOMAIN = "mail.example.test";
import fs from "node:fs";
try { fs.rmSync("./data/test.db"); fs.rmSync("./data/test.db-wal"); fs.rmSync("./data/test.db-shm"); } catch {}

const sent: any[] = [];
let events: any[] = [];
let n = 0;
const ev = (e: any) => ({ id: "sevt_" + ++n, processed_at: new Date(Date.now() + n).toISOString(), ...e });
const fake = {
  beta: {
    sessions: {
      create: async () => ({ id: "sesn_1", status: "idle" }),
      events: {
        send: async (_sid: string, body: any) => { sent.push(...body.events); },
        list: async function* () { for (const e of events) yield e; },
      },
    },
  },
};

const { _setClientForTests, _tickForTests, decidePending } = await import("../src/agent.js");
_setClientForTests(fake);
const { app } = await import("../src/web.js");
const { q, db } = await import("../src/db.js");
const server = app.listen(0);
const base = `http://localhost:${(server.address() as any).port}`;
const ok = (cond: boolean, msg: string) => { if (!cond) { console.error("FAIL:", msg); process.exit(1); } console.log("ok -", msg); };

// login -> auth -> profile
await fetch(base + "/login", { method: "POST", body: new URLSearchParams({ email: "tester@example.test" }) });
const tok = db.prepare("SELECT token FROM login_tokens").get() as any;
const auth = await fetch(base + "/auth?t=" + tok.token, { redirect: "manual" });
const cookie = auth.headers.get("set-cookie")!.split(";")[0];
const post = (path: string, data: Record<string, string>) => fetch(base + path, { method: "POST", redirect: "manual", headers: { cookie }, body: new URLSearchParams(data) });
await post("/profile", { name: "ישראל ישראלי", phone: "050-1234567", id_number: "123456789" });
ok(q.userByEmail.get("tester@example.test")!.name === "ישראל ישראלי", "profile saved");

// open a case
await post("/cases", { story: "חברת הסלולר חייבה אותי פעמיים על אותו חודש, 89 שקל כל פעם", authorize: "on" });
const c = db.prepare("SELECT * FROM cases").get() as any;
ok(c.session_id === "sesn_1" && c.status === "researching", "case started a session");
ok(sent.some((e) => e.type === "user.message" && e.content[0].text.includes("ישראל ישראלי")), "brief sent to agent");

// agent: status + email + followup + message
events = [
  ev({ type: "agent.custom_tool_use", name: "set_status", input: { status: "waiting_company", title: "חיוב כפול בסלולר", company: "חברת סלולר", summary: "שלחתי פנייה לשירות הלקוחות." } }),
  ev({ type: "agent.custom_tool_use", name: "send_email", input: { to: "service@company.test", to_name: "שירות לקוחות", source: "https://company.test/contact", subject: "חיוב כפול", body: "שלום, ..." } }),
  ev({ type: "agent.custom_tool_use", name: "schedule_followup", input: { days: 5, reason: "לבדוק אם ענו" } }),
  ev({ type: "agent.message", content: [{ type: "text", text: "שלחתי מייל לחברה." }] }),
  ev({ type: "session.status_idle", stop_reason: { type: "end_turn" } }),
];
await _tickForTests();
const c2 = q.caseById.get(c.id)!;
ok(c2.status === "waiting_company" && c2.title === "חיוב כפול בסלולר", "status updated");
ok(q.messagesByCase.all(c.id).some((m) => m.kind === "out_email" && m.addr!.includes("service@company.test")), "email recorded as sent");
ok(sent.filter((e) => e.type === "user.custom_tool_result").length === 3, "three tool results returned");
ok(!!c2.followup_at && c2.active === 0, "follow-up scheduled and case went quiet");

// running the tick again must not repeat anything
await _tickForTests();
ok(sent.filter((e) => e.type === "user.custom_tool_result").length === 3, "no duplicate handling");

// inbound reply from company
const r = await fetch(base + "/inbound/postmark/dev-secret", { method: "POST", headers: { "content-type": "application/json" },
  body: JSON.stringify({ From: "service@company.test", FromFull: { Email: "service@company.test" }, OriginalRecipient: `case-${c.id}@mail.example.test`, Subject: "Re: חיוב כפול", TextBody: "בדקנו, יינתן זיכוי." }) });
ok(r.ok, "inbound webhook accepted");
ok(sent.some((e) => e.type === "user.message" && e.content[0].text.startsWith("[מייל נכנס]")), "reply forwarded to agent");
ok(q.caseById.get(c.id)!.active === 1, "case active again");

// approval mode
db.prepare("UPDATE cases SET approve_each = 1").run();
events.push(ev({ type: "agent.custom_tool_use", name: "send_email", input: { to: "service@company.test", to_name: "שירות", source: "https://x", subject: "תודה", body: "גוף" } }));
await _tickForTests();
const p = q.pendingByCase.all(c.id)[0];
ok(!!p && q.caseById.get(c.id)!.status === "awaiting_approval", "email waits for approval");
const before = sent.filter((e) => e.type === "user.custom_tool_result").length;
await decidePending(p.id, true, { body: "גוף ערוך" });
ok(sent.filter((e) => e.type === "user.custom_tool_result").length === before + 1, "approval sends and returns the tool result");
ok(q.messagesByCase.all(c.id).some((m) => m.kind === "out_email" && m.body.startsWith("גוף ערוך")), "edited body was sent");

// case page renders
const page = await (await fetch(base + "/case/" + c.id, { headers: { cookie } })).text();
ok(page.includes("חיוב כפול בסלולר") && page.includes("בדקנו, יינתן זיכוי"), "case page shows title and reply");

server.close();
console.log("\nall good");
process.exit(0);
