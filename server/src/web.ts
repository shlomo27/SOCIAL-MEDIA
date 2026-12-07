import crypto from "node:crypto";
import express, { Request, Response, NextFunction } from "express";
import { config, devMode } from "./config.js";
import { addMessage, Case, db, Message, q, updateCase, User } from "./db.js";
import { caseAddress, caseIdFromInbound, inboundText, InboundEmail, sendEmail } from "./email.js";
import { decidePending, startCase, STATUS_LABEL, tellAgent } from "./agent.js";

export const app = express();
app.disable("x-powered-by");
app.use("/inbound", express.json({ limit: "15mb" }));
app.use(express.urlencoded({ extended: false, limit: "200kb" }));

/* ---------------- helpers ---------------- */
const esc = (s: unknown) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]!);
const token = () => crypto.randomBytes(24).toString("base64url");
const fmt = (ms: number) => new Date(ms).toLocaleString("he-IL", { timeZone: "Asia/Jerusalem", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });

function cookie(req: Request, name: string) {
  const m = (req.headers.cookie || "").match(new RegExp("(?:^|; )" + name + "=([^;]+)"));
  return m ? decodeURIComponent(m[1]) : null;
}
type Authed = Request & { user?: User };
function loadUser(req: Authed, _res: Response, next: NextFunction) {
  const t = cookie(req, "bs");
  if (t) {
    const row = db.prepare<[string, number], { user_id: number }>("SELECT user_id FROM sessions_web WHERE token = ? AND expires_at > ?").get(t, Date.now());
    if (row) req.user = q.userById.get(row.user_id);
  }
  next();
}
app.use(loadUser);
function needUser(req: Authed, res: Response, next: NextFunction) {
  if (!req.user) return res.redirect("/");
  next();
}
function ownCase(req: Authed, res: Response): Case | null {
  const c = q.caseById.get(String(req.params.id));
  if (!c || c.user_id !== req.user!.id) {
    res.status(404).send(page("לא נמצא", `<p>התיק לא נמצא.</p><p><a href="/">חזרה</a></p>`));
    return null;
  }
  return c;
}

function page(title: string, body: string, opts: { refresh?: number } = {}) {
  return `<!doctype html><html lang="he" dir="rtl"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
${opts.refresh ? `<meta http-equiv="refresh" content="${opts.refresh}">` : ""}
<title>${esc(title)} · בשמי</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=IBM+Plex+Sans+Hebrew:wght@400;500;600;700&family=Suez+One&family=Frank+Ruhl+Libre:wght@400;500&display=swap">
<style>${CSS}</style></head><body>
<header class="top"><div class="wrap"><a class="logo" href="/"><span class="seal">✓</span>בשמי</a><small>פונים לחברות בשבילך</small></div></header>
<main class="wrap">${body}</main>
<footer class="wrap">בשמי פונה לחברות בשמך ובהרשאתך. זה לא ייעוץ משפטי.</footer>
</body></html>`;
}

const CSS = `
:root{--bg:#F4F5F9;--surface:#fff;--sunk:#E9EBF3;--paper:#FFFDF7;--ink:#171A2C;--muted:#5D6280;--line:#D9DCE8;--accent:#3445D1;--accent-ink:#fff;--accent-soft:#E4E7FB;--stamp:#C2334D;--ok:#1C7C54;--ok-soft:#DDF2E8;--warn:#9A5B00;--warn-soft:#FBEFD9;
--f-display:"Suez One","IBM Plex Sans Hebrew",serif;--f-body:"IBM Plex Sans Hebrew",system-ui,Arial,sans-serif;--f-letter:"Frank Ruhl Libre","David",serif}
@media (prefers-color-scheme:dark){:root{--bg:#0F1120;--surface:#181B2E;--sunk:#21253C;--paper:#1E2134;--ink:#E8EAF4;--muted:#9AA0BF;--line:#2B3050;--accent:#8F9BFF;--accent-ink:#0E1130;--accent-soft:#262B52;--stamp:#F0778C;--ok:#5FD3A0;--ok-soft:#173A2E;--warn:#F2B55C;--warn-soft:#3A2C14;color-scheme:dark}}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font-family:var(--f-body);font-size:16px;line-height:1.55}
a{color:var(--accent)}.wrap{max-width:760px;margin-inline:auto;padding-inline:max(16px,env(safe-area-inset-left))}
header.top{background:var(--surface);border-bottom:1px solid var(--line);position:sticky;top:0;z-index:5}
header.top .wrap{display:flex;justify-content:space-between;align-items:center;padding-block:10px}
.logo{display:flex;gap:10px;align-items:center;font-family:var(--f-display);font-size:1.5rem;color:var(--ink);text-decoration:none}
.seal{width:32px;height:32px;border-radius:50%;border:2.5px solid var(--stamp);color:var(--stamp);display:grid;place-items:center;font-size:.9rem;transform:rotate(-12deg)}
small,.meta{color:var(--muted);font-size:.88rem}
h1{font-family:var(--f-display);font-weight:400;font-size:clamp(1.6rem,5vw,2.4rem);line-height:1.15;margin:26px 0 8px;text-wrap:balance}
h1 em{font-style:normal;color:var(--accent)}
.panel{background:var(--surface);border:1px solid var(--line);border-radius:14px;padding:18px;margin-top:14px;display:grid;gap:12px}
.panel h2{margin:0;font-size:1.05rem}
.btn{display:inline-flex;justify-content:center;align-items:center;gap:6px;border:0;border-radius:10px;padding:11px 18px;font:inherit;font-weight:600;background:var(--accent);color:var(--accent-ink);cursor:pointer;text-decoration:none}
.btn.ghost{background:var(--surface);color:var(--ink);border:1.5px solid var(--line)}.btn.danger{background:transparent;color:var(--stamp);border:1.5px solid var(--stamp)}
label.field{display:grid;gap:5px}label.field span{font-weight:500;font-size:.93rem}
input,textarea{font:inherit;color:inherit;border:1.5px solid var(--line);background:var(--surface);border-radius:10px;padding:10px 12px;width:100%}
textarea{min-height:110px;resize:vertical}
.check{display:flex;gap:10px;align-items:flex-start;font-size:.93rem}.check input{width:auto;margin-top:4px}
.row{display:flex;gap:8px;flex-wrap:wrap;align-items:center}
.pill{font-size:.78rem;font-weight:600;padding:3px 10px;border-radius:999px;background:var(--sunk);color:var(--muted);white-space:nowrap}
.pill.needs_user,.pill.awaiting_approval,.pill.complaint_ready{background:var(--stamp);color:#fff}
.pill.waiting_company,.pill.negotiating,.pill.escalated{background:var(--warn-soft);color:var(--warn)}
.pill.resolved,.pill.partially_resolved{background:var(--ok-soft);color:var(--ok)}
.case-card{display:grid;gap:4px;background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:14px 16px;color:inherit;text-decoration:none}
.case-card:hover{border-color:var(--accent)}.cc-top{display:flex;justify-content:space-between;gap:8px;flex-wrap:wrap}
.callout{border-radius:10px;padding:12px 14px;font-size:.95rem;white-space:pre-wrap}
.callout.attn{background:var(--warn-soft);color:var(--ink);border:1.5px solid var(--warn)}
.callout.info{background:var(--accent-soft)}
.paper{background:var(--paper);border:1px solid var(--line);border-radius:6px;padding:18px 20px;font-family:var(--f-letter);font-size:1.03rem;line-height:1.75;white-space:pre-wrap;overflow-wrap:anywhere}
.paper b{font-family:var(--f-body);font-size:.85rem;display:block;color:var(--muted);font-weight:500;margin-bottom:6px}
.tl{list-style:none;margin:0;padding:0;display:grid;gap:12px}
.tl li{display:grid;gap:4px}.tl .who{font-size:.8rem;font-weight:600;color:var(--muted)}
.tl .agent{background:var(--accent-soft);border-radius:12px;padding:10px 14px;white-space:pre-wrap}
.tl .user{background:var(--sunk);border-radius:12px;padding:10px 14px;white-space:pre-wrap}
footer{color:var(--muted);font-size:.8rem;text-align:center;padding-block:24px 34px}
`;

/* ---------------- auth ---------------- */
app.get("/", (req: Authed, res) => {
  if (!req.user) {
    return res.send(page("כניסה", `
      <h1>ספרו מה קרה. <em>אנחנו נפנה בשמכם.</em></h1>
      <p class="meta">הסוכן מוצא לאן פונים, שולח בשמכם, עוקב אחרי התשובות, שולח תזכורות ומכין תלונה לגוף הפיקוח אם צריך.</p>
      <form class="panel" method="post" action="/login">
        <label class="field"><span>המייל שלך</span><input type="email" name="email" required autocomplete="email" dir="ltr"></label>
        <button class="btn" type="submit">שלחו לי קישור כניסה</button>
        <small>אין סיסמה. נשלח למייל קישור שמכניס אותך.</small>
      </form>`));
  }
  const u = req.user;
  if (!u.name) return res.redirect("/profile");
  const cases = q.casesByUser.all(u.id);
  res.send(page("הפניות שלי", `
    <h1>מה קרה?</h1>
    <form class="panel" method="post" action="/cases">
      <label class="field"><span>תארו את הבעיה במילים שלכם: עם איזו חברה, מה קרה ומה אתם רוצים שיקרה</span>
        <textarea name="story" required minlength="15" maxlength="4000" placeholder="למשל: חברת הסלולר חייבה אותי פעמיים על חודש אוקטובר, 89 ₪ כל פעם. אני רוצה החזר."></textarea></label>
      <label class="check"><input type="checkbox" name="authorize" required> <span>אני מסמיך/ה את "בשמי" לפנות בשמי לחברה ולגופים הרלוונטיים בעניין הזה, ולמסור להם את הפרטים שבפרופיל שלי לצורך זיהוי.</span></label>
      <label class="check"><input type="checkbox" name="approve_each"> <span>לשאול אותי לפני כל מייל שנשלח (אחרת הסוכן שולח לבד ושולח לי העתק)</span></label>
      <button class="btn" type="submit">התחילו לטפל</button>
    </form>
    <h2 style="margin-top:28px;font-size:1rem">הפניות שלי</h2>
    <div style="display:grid;gap:10px">${cases.length ? cases.map((c) => `
      <a class="case-card" href="/case/${c.id}"><div class="cc-top"><strong>${esc(c.title || c.story.slice(0, 50))}</strong><span class="pill ${esc(c.status)}">${esc(STATUS_LABEL[c.status] || c.status)}</span></div>
      <div class="meta">${esc(c.company || "")}${c.company ? " · " : ""}עודכן ${fmt(c.updated_at)}</div></a>`).join("") : `<p class="meta">עוד אין פניות.</p>`}</div>
    <p class="meta" style="margin-top:24px"><a href="/profile">הפרטים שלי</a> · <a href="/logout">יציאה</a></p>`));
});

app.post("/login", async (req, res) => {
  const email = String(req.body.email || "").trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.redirect("/");
  if (config.allowedEmails.length && !config.allowedEmails.includes(email))
    return res.send(page("הגישה סגורה", `<h1>בשמי עדיין בבדיקות</h1><p>כרגע הכניסה פתוחה רק למשתמשים מוזמנים.</p><p><a href="/">חזרה</a></p>`));
  const t = token();
  db.prepare("INSERT INTO login_tokens (token, email, expires_at) VALUES (?, ?, ?)").run(t, email, Date.now() + 30 * 60e3);
  const link = `${config.baseUrl}/auth?t=${t}`;
  try {
    await sendEmail({ from: `בשמי <login@${config.mailDomain}>`, to: email, subject: "הקישור שלך לכניסה לבשמי", text: `לכניסה לחשבון לחצו על הקישור (בתוקף ל-30 דקות):\n${link}\n\nאם לא ביקשתם להיכנס, אפשר להתעלם מהמייל.` });
  } catch (e) {
    console.error(e);
  }
  res.send(page("בדקו את המייל", `<h1>שלחנו לך קישור</h1><p>בדקו את תיבת המייל של <b dir="ltr">${esc(email)}</b> ולחצו על הקישור.</p>
    ${devMode ? `<p class="callout info">מצב פיתוח: המייל לא נשלח באמת. <a href="${esc(link)}">כניסה ישירה</a></p>` : ""}`));
});

app.get("/auth", (req, res) => {
  const t = String(req.query.t || "");
  const row = db.prepare<[string, number], { email: string }>("SELECT email FROM login_tokens WHERE token = ? AND expires_at > ?").get(t, Date.now());
  if (!row) return res.send(page("הקישור פג", `<h1>הקישור לא בתוקף</h1><p><a href="/">בקשו קישור חדש</a></p>`));
  db.prepare("DELETE FROM login_tokens WHERE token = ?").run(t);
  let user = q.userByEmail.get(row.email);
  if (!user) {
    q.insertUser.run(row.email, Date.now());
    user = q.userByEmail.get(row.email)!;
  }
  const st = token();
  db.prepare("INSERT INTO sessions_web (token, user_id, expires_at) VALUES (?, ?, ?)").run(st, user.id, Date.now() + 60 * 864e5);
  const secure = config.baseUrl.startsWith("https") ? "; Secure" : "";
  res.setHeader("Set-Cookie", `bs=${st}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${60 * 86400}${secure}`);
  res.redirect(user.name ? "/" : "/profile");
});

app.get("/logout", (req, res) => {
  const t = cookie(req, "bs");
  if (t) db.prepare("DELETE FROM sessions_web WHERE token = ?").run(t);
  res.setHeader("Set-Cookie", "bs=; Path=/; Max-Age=0");
  res.redirect("/");
});

app.get("/profile", needUser, (req: Authed, res) => {
  const u = req.user!;
  res.send(page("הפרטים שלי", `
    <h1>הפרטים שלך</h1>
    <p class="meta">הסוכן משתמש בפרטים האלה כדי לחתום על הפניות ולהזדהות מול החברות.</p>
    <form class="panel" method="post" action="/profile">
      <label class="field"><span>שם מלא</span><input name="name" required maxlength="80" value="${esc(u.name)}" autocomplete="name"></label>
      <label class="field"><span>טלפון</span><input name="phone" maxlength="20" value="${esc(u.phone)}" inputmode="tel" dir="ltr" autocomplete="tel"></label>
      <label class="field"><span>תעודת זהות (לא חובה)</span><input name="id_number" maxlength="12" value="${esc(u.id_number)}" inputmode="numeric" dir="ltr">
        <small>חברות רבות מבקשות ת.ז. כדי לזהות לקוח. הסוכן שולח אותה רק לכתובת רשמית של החברה או של גוף הפיקוח.</small></label>
      <button class="btn" type="submit">שמירה</button>
    </form>`));
});
app.post("/profile", needUser, (req: Authed, res) => {
  const name = String(req.body.name || "").trim().slice(0, 80);
  if (!name) return res.redirect("/profile");
  q.updateProfile.run(name, String(req.body.phone || "").trim().slice(0, 20), String(req.body.id_number || "").replace(/\D/g, "").slice(0, 12), req.user!.id);
  res.redirect("/");
});

/* ---------------- cases ---------------- */
app.post("/cases", needUser, async (req: Authed, res) => {
  const story = String(req.body.story || "").trim().slice(0, 4000);
  if (story.length < 15 || !req.body.authorize) return res.redirect("/");
  const id = crypto.randomBytes(6).toString("hex");
  const now = Date.now();
  db.prepare("INSERT INTO cases (id, user_id, story, approve_each, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, req.user!.id, story, req.body.approve_each ? 1 : 0, now, now);
  addMessage(id, "user", story);
  try {
    await startCase(q.caseById.get(id)!, req.user!);
  } catch (e) {
    console.error(e);
    updateCase(id, { status: "error", summary: "לא הצלחנו להפעיל את הסוכן. נסו שוב מאוחר יותר." });
  }
  res.redirect(`/case/${id}`);
});

const KIND_LABEL: Record<string, string> = { agent: "הסוכן", user: "את/ה", out_email: devMode ? "טיוטת מייל (מצב בדיקה: לא נשלח באמת)" : "מייל שנשלח", in_email: "מייל שהתקבל", system: "מערכת" };
function timeline(msgs: Message[]) {
  return `<ol class="tl">${msgs.slice().reverse().map((m) => {
    const head = `<span class="who">${esc(KIND_LABEL[m.kind] || m.kind)} · ${fmt(m.created_at)}</span>`;
    if (m.kind === "out_email" || m.kind === "in_email") {
      return `<li>${head}<div class="paper"><b>${m.kind === "out_email" ? "אל" : "מאת"}: ${esc(m.addr)}<br>נושא: ${esc(m.subject)}</b>${esc(m.body)}</div></li>`;
    }
    return `<li>${head}<div class="${m.kind === "user" ? "user" : "agent"}">${m.subject ? `<b>${esc(m.subject)}:</b> ` : ""}${esc(m.body)}</div></li>`;
  }).join("")}</ol>`;
}

app.get("/case/:id", needUser, (req: Authed, res) => {
  const c = ownCase(req, res);
  if (!c) return;
  const pend = q.pendingByCase.all(c.id).filter((p) => p.state === "awaiting");
  const complaint = c.complaint ? (JSON.parse(c.complaint) as { regulator: string; how: string; text: string }) : null;
  const closed = ["resolved", "partially_resolved", "not_resolved"].includes(c.status);
  const body = `
    <p class="meta" style="margin-top:18px"><a href="/">→ כל הפניות</a></p>
    <h1>${esc(c.title || "פנייה חדשה")}</h1>
    <div class="row"><span class="pill ${esc(c.status)}">${esc(STATUS_LABEL[c.status] || c.status)}</span>${c.company ? `<span class="meta">${esc(c.company)}</span>` : ""}
      ${c.followup_at && !closed ? `<span class="meta">· בדיקה הבאה: ${fmt(c.followup_at)}</span>` : ""}</div>
    ${c.summary ? `<div class="callout info" style="margin-top:12px">${esc(c.summary)}</div>` : ""}

    ${pend.map((p) => {
      const i = JSON.parse(p.input);
      return `<form class="panel" method="post" action="/case/${c.id}/pending/${p.id}">
        <h2>מייל ממתין לאישור שלך</h2>
        <div class="meta">אל: ${esc(i.to_name)} &lt;<span dir="ltr">${esc(i.to)}</span>&gt; · <a href="${esc(String(i.source || "").startsWith("http") ? i.source : "#")}" target="_blank" rel="noopener">איפה נמצאה הכתובת</a></div>
        <label class="field"><span>נושא</span><input name="subject" value="${esc(i.subject)}"></label>
        <label class="field"><span>תוכן</span><textarea name="body" style="min-height:260px;font-family:var(--f-letter)">${esc(i.body)}</textarea></label>
        <div class="row"><button class="btn" name="action" value="approve">אישור ושליחה</button><button class="btn danger" name="action" value="reject">לא לשלוח</button></div>
      </form>`;
    }).join("")}

    ${c.status === "needs_user" && c.question ? `<form class="panel" method="post" action="/case/${c.id}/answer">
      <h2>הסוכן צריך ממך משהו</h2>
      <div class="callout attn">${esc(c.question)}</div>
      <label class="field"><span>התשובה שלך</span><textarea name="text" required maxlength="6000"></textarea></label>
      <button class="btn" type="submit">שליחה לסוכן</button></form>` : ""}

    ${complaint ? `<section class="panel"><h2>תלונה ל${esc(complaint.regulator)}</h2>
      <div class="callout attn">${esc(complaint.how)}</div>
      <div class="paper">${esc(complaint.text)}</div>
      <small>העתיקו את הטקסט לטופס. צרפו את המיילים מהתיק (מופיעים למטה).</small></section>` : ""}

    ${!closed && !(c.status === "needs_user" && c.question) ? `<form class="panel" method="post" action="/case/${c.id}/answer">
      <h2>לעדכן את הסוכן</h2>
      <label class="field"><span>קיבלת תשובה בטלפון, הגשת תלונה, או שיש משהו חדש? כתבו כאן</span><textarea name="text" required maxlength="6000" style="min-height:80px"></textarea></label>
      <button class="btn ghost" type="submit">שליחה לסוכן</button></form>` : ""}

    <section class="panel"><h2>מה קרה עד עכשיו</h2>${timeline(q.messagesByCase.all(c.id))}</section>
    <p class="meta">כתובת התיק: <span dir="ltr">${esc(caseAddress(c.id))}</span>. אפשר להעביר אליה מיילים מהחברה.</p>`;
  res.send(page(c.title || "פנייה", body, { refresh: c.active && !pend.length && c.status !== "needs_user" ? 20 : undefined }));
});

app.post("/case/:id/answer", needUser, (req: Authed, res) => {
  const c = ownCase(req, res);
  if (!c) return;
  const text = String(req.body.text || "").trim().slice(0, 6000);
  if (text) {
    addMessage(c.id, "user", text);
    updateCase(c.id, { question: null, status: c.status === "needs_user" ? "negotiating" : c.status });
    tellAgent(c.id, `[תשובת הלקוח] ${text}`);
  }
  res.redirect(`/case/${c.id}`);
});

app.post("/case/:id/pending/:pid", needUser, async (req: Authed, res) => {
  const c = ownCase(req, res);
  if (!c) return;
  const p = q.pendingById.get(Number(req.params.pid));
  if (p && p.case_id === c.id) {
    try {
      await decidePending(p.id, req.body.action === "approve", { subject: String(req.body.subject || ""), body: String(req.body.body || "") });
    } catch (e) {
      console.error(e);
    }
  }
  res.redirect(`/case/${c.id}`);
});

/* ---------------- inbound email (Postmark webhook) ---------------- */
app.post("/inbound/postmark/:secret", (req, res) => {
  if (req.params.secret !== config.inboundSecret) return res.status(403).end();
  const m = req.body as InboundEmail;
  const id = caseIdFromInbound(m);
  const c = id ? q.caseById.get(id) : undefined;
  if (!c) return res.status(200).json({ ignored: true }); // 200 so the provider does not retry
  const from = (m.FromFull?.Email || m.From || "").toLowerCase();
  const text = inboundText(m);
  const user = q.userById.get(c.user_id)!;
  if (from === user.email.toLowerCase()) {
    addMessage(c.id, "user", text);
    updateCase(c.id, { question: null });
    tellAgent(c.id, `[תשובת הלקוח] (במייל) ${text}`);
  } else {
    addMessage(c.id, "in_email", text, m.From || from, m.Subject || "");
    if (["resolved", "partially_resolved", "not_resolved"].includes(c.status)) updateCase(c.id, { status: "negotiating" });
    tellAgent(c.id, `[מייל נכנס] מאת: ${m.From || from}\nנושא: ${m.Subject || ""}\n\n${text}`);
  }
  res.status(200).json({ ok: true });
});

app.get("/health", (_req, res) => res.json({ ok: true }));
