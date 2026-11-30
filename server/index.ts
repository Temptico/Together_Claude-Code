import "./tz.js";
import express from "express";
import path from "path";
import { fileURLToPath } from "url";
import { timingSafeEqual } from "node:crypto";
import { sql } from "drizzle-orm";
import { db } from "./db.js";
import { initSentry, Sentry } from "./sentry.js";
import { runMigrations } from "./migrate.js";
import { runSeed } from "./seed.js";
import { registerRoutes } from "./routes.js";
import {
  getUserByConnectCode,
  getAdminStats,
  getUserByEmail,
  deleteUserAccount,
  getAllFeedbackWithUsers,
  getAllUsers,
  getPlannedDatesDebug,
} from "./storage.js";
import { notifyAllLocalized } from "./push.js";
import { broadcastTargets, sendBroadcast } from "./broadcast.js";
import { z } from "zod";
import { sendWelcomeEmail, sendGamesAnnouncementEmail } from "./email.js";
import { gamesAnnouncementNotification } from "./notificationText.js";
import { startScheduler, stopScheduler } from "./scheduler.js";
import { trustProxy } from "./trustedProxies.js";
import { registerAdventAdmin } from "./adventAdmin.js";
import { sendInBatches } from "./batchSend.js";
import { GAMES, type GameSlug } from "../shared/schema.js";
import { errorCodeFor } from "../shared/errorCodes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

// Wraps an async handler so a rejected promise reaches Express's error
// handler instead of becoming an unhandled rejection (Express 4 doesn't do
// this itself).
const ah =
  (fn: (req: express.Request, res: express.Response) => Promise<void>) =>
  (req: express.Request, res: express.Response, next: express.NextFunction) =>
    fn(req, res).catch(next);

// The admin key may arrive in the body (API calls from the dashboard), the
// query (first open of /admin) or the cookie set by that first open. The
// comparison is constant-time so response timing can't leak the key.
function adminKeyOk(candidate: unknown): boolean {
  const secret = process.env.ADMIN_SECRET;
  if (!secret || typeof candidate !== "string") return false;
  const a = Buffer.from(candidate);
  const b = Buffer.from(secret);
  return a.length === b.length && timingSafeEqual(a, b);
}

function cookieValue(req: express.Request, name: string): string | undefined {
  const raw = req.headers.cookie;
  if (!raw) return undefined;
  for (const part of raw.split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return undefined;
}

function adminAuthorized(req: express.Request): boolean {
  return adminKeyOk(req.body?.key) || adminKeyOk(req.query.key) || adminKeyOk(cookieValue(req, "admin_key"));
}

// Things production can't run without. Each used to fail quietly: no
// DATABASE_URL meant an embedded database on Render's ephemeral disk (wiped
// at every deploy), no VAPID keys meant fresh ephemeral keys per boot (every
// push subscription broken after a restart), no RESEND_API_KEY meant nobody
// could receive a login code.
function assertProductionEnv() {
  if (process.env.NODE_ENV !== "production") return;
  const missing = ["DATABASE_URL", "VAPID_PUBLIC_KEY", "VAPID_PRIVATE_KEY", "RESEND_API_KEY"].filter((k) => !process.env[k]);
  if (missing.length > 0) {
    throw new Error(`Missing required environment variables in production: ${missing.join(", ")}`);
  }
}

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

async function main() {
  assertProductionEnv();
  initSentry();
  await runMigrations();
  await runSeed();

  const app = express();
  // The custom domain routes through two proxy hops before reaching the app
  // — Cloudflare's edge, then Render's own internal load balancer (confirmed
  // via a one-off /api/admin/ip-debug check: X-Forwarded-For carried the
  // real client IP followed by Cloudflare's edge IP). Trusting only one hop
  // would treat every visitor as Cloudflare's edge and lock everyone out of
  // login together; trusting two unconditionally let direct *.onrender.com
  // callers spoof their IP — see trustedProxies.ts.
  app.set("trust proxy", trustProxy);
  app.use(express.json({ limit: "8mb" })); // accommodates base64-encoded date photos

  // Error responses are `{ error: "<Slovenian text>" }` throughout; attach a
  // stable `code` for the ones the client knows how to translate, without
  // every route having to care.
  app.use((_req, res, next) => {
    const json = res.json.bind(res);
    res.json = (body: any) => {
      if (body && typeof body === "object" && typeof body.error === "string" && !body.code) {
        const code = errorCodeFor(body.error);
        if (code) body = { ...body, code };
      }
      return json(body);
    };
    next();
  });

  registerRoutes(app);
  registerAdventAdmin(app, { ah, adminAuthorized, escapeHtml });

  app.post("/api/admin/broadcast", ah(async (req, res) => {
    if (!adminAuthorized(req)) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const text = z.object({ title: z.string().max(80).optional(), body: z.string().max(300).optional() });
    const parsed = z
      .object({
        texts: z.object({ sl: text, en: text.optional(), hr: text.optional() }),
        audience: z.enum(["all", "advent-not-joined"]).default("all"),
      })
      .safeParse(req.body);
    if (!parsed.success || !parsed.data.texts.sl.body?.trim()) {
      res.status(400).json({ error: "Manjka slovensko besedilo obvestila" });
      return;
    }
    const result = await sendBroadcast(parsed.data.texts, parsed.data.audience);
    res.json({ ok: true, recipients: result.recipients });
  }));

  app.post("/api/admin/send-welcome-emails", ah(async (req, res) => {
    if (!adminAuthorized(req)) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const allUsers = await getAllUsers();
    // Each send is already localized to that user's own language and
    // fire-and-forget internally (sendWelcomeEmail never throws). Batched
    // (not a plain Promise.all) to stay under Resend's 10 req/s cap.
    await sendInBatches(allUsers, 8, 1100, (u) => sendWelcomeEmail(u.email, u.name, u.language));
    res.json({ ok: true, recipients: allUsers.length });
  }));

  app.post("/api/admin/broadcast-games-notification", ah(async (req, res) => {
    if (!adminAuthorized(req)) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const result = await notifyAllLocalized((lang) => ({
      title: "Together",
      body: gamesAnnouncementNotification(lang),
      tag: "games-announcement",
    }));
    res.json({ ok: true, recipients: result.recipients });
  }));

  app.post("/api/admin/send-games-announcement-emails", ah(async (req, res) => {
    if (!adminAuthorized(req)) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const allUsers = await getAllUsers();
    // Batched (not a plain Promise.all) to stay under Resend's 10 req/s cap.
    await sendInBatches(allUsers, 8, 1100, (u) => sendGamesAnnouncementEmail(u.email, u.name, u.language));
    res.json({ ok: true, recipients: allUsers.length });
  }));

  app.post("/api/admin/delete-user", ah(async (req, res) => {
    const { email } = req.body || {};
    if (!adminAuthorized(req)) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    if (typeof email !== "string" || !email) {
      res.status(400).json({ error: "Manjka e-poštni naslov" });
      return;
    }
    const user = await getUserByEmail(email.trim().toLowerCase());
    if (!user) {
      res.status(404).json({ error: "Računa s tem e-poštnim naslovom ne najdemo" });
      return;
    }
    await deleteUserAccount(user);
    res.json({ ok: true, name: user.name, email: user.email });
  }));

  // Read-only diagnostic used to investigate "my date photos disappeared"
  // reports — returns whether each planned date has a photo, not the photo
  // data itself. Temporary tool, safe to leave in place.
  app.get("/api/admin/planned-dates-debug", ah(async (req, res) => {
    if (!adminAuthorized(req)) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    const email = String(req.query.email || "").trim().toLowerCase();
    if (!email) {
      res.status(400).json({ error: "Manjka e-poštni naslov" });
      return;
    }
    const user = await getUserByEmail(email);
    if (!user) {
      res.status(404).json({ error: "Računa s tem e-poštnim naslovom ne najdemo" });
      return;
    }
    const rows = await getPlannedDatesDebug(user);
    res.json({ ok: true, name: user.name, email: user.email, count: rows.length, rows });
  }));

  app.get("/admin", ah(async (req, res) => {
    if (!adminAuthorized(req)) {
      res.status(404).send("Not found");
      return;
    }
    // Move the key from the URL (which lands in proxy/browser logs) into an
    // httpOnly cookie, then serve the dashboard from the clean path. The
    // dashboard's API calls send the cookie, so the page never embeds it.
    if (typeof req.query.key === "string") {
      res.cookie("admin_key", req.query.key, { httpOnly: true, sameSite: "strict", secure: req.secure, maxAge: 12 * 60 * 60 * 1000, path: "/" });
      res.redirect("/admin");
      return;
    }
    const key = "";
    const stats = await getAdminStats();
    const [pushAll, pushAdvent] = await Promise.all([broadcastTargets("all"), broadcastTargets("advent-not-joined")]);
    const pushByLang = (users: { language: string }[]) =>
      ["sl", "hr", "en"].map((l) => `${l.toUpperCase()} ${users.filter((u) => u.language === l).length}`).join(" · ");
    const esc = escapeHtml;
    const rows = stats.recentUsers
      .map(
        (u) =>
          `<tr><td>${esc(u.name)}</td><td>${esc(u.email)}</td><td>${u.connected ? "✅" : "—"}</td><td>${esc(u.source || "—")}</td><td>${new Date(u.createdAt).toLocaleDateString("sl-SI")}</td><td><button class="del-btn" data-email="${esc(u.email)}" data-name="${esc(u.name)}">Izbriši</button></td></tr>`
      )
      .join("");

    const FEEDBACK_LABELS: Record<string, string> = {
      praise: "💛 Pohvala",
      suggestion: "💡 Predlog",
      problem: "⚠️ Težava",
      other: "💬 Drugo",
    };
    const allFeedback = await getAllFeedbackWithUsers();
    const feedbackRows = allFeedback
      .map(
        (f: { category: string; userName: string | null; userEmail: string | null; text: string; createdAt: Date }) =>
          `<tr><td>${FEEDBACK_LABELS[f.category] || esc(f.category)}</td><td>${esc(f.userName || "?")}<br><span style="color:#7a6f68;font-size:0.8rem">${esc(f.userEmail || "")}</span></td><td>${esc(f.text)}</td><td>${new Date(f.createdAt).toLocaleDateString("sl-SI")}</td></tr>`
      )
      .join("");

    const milestoneBreakdown = Object.entries(stats.milestonesByType)
      .sort(([a], [b]) => Number(a.replace("streak_", "")) - Number(b.replace("streak_", "")))
      .map(([type, n]) => `${type.replace("streak_", "")}d: ${n}`)
      .join(" · ");
    const CLICK_SOURCE_LABELS: Record<string, string> = { date_idea: "ideja", milestone: "mejnik" };
    const clicksBreakdown = Object.entries(stats.tempticoClicksBySource)
      .map(([source, n]) => `${CLICK_SOURCE_LABELS[source] || source}: ${n}`)
      .join(" · ");
    const gamesBreakdown = Object.entries(stats.gameRoundsBySlug)
      .map(([slug, n]) => `${GAMES[slug as GameSlug]?.name || slug}: ${n}`)
      .join(" · ");

    // Tagged QR codes/links (e.g. ?src=paket on the packaging QR): visits
    // recorded the moment anyone lands with that tag, signups only for
    // those who go on to register — pairing the two turns "N scans" into a
    // real conversion number.
    const acquisitionSources = Array.from(
      new Set([...Object.keys(stats.visitsBySource), ...Object.keys(stats.signupsBySource)])
    ).sort();
    const acquisitionRows = acquisitionSources
      .map((source) => {
        const visits = stats.visitsBySource[source] || 0;
        const signups = stats.signupsBySource[source] || 0;
        const rate = visits > 0 ? `${Math.round((signups / visits) * 100)}%` : "–";
        return `<tr><td>${esc(source)}</td><td>${visits}</td><td>${signups}</td><td>${rate}</td></tr>`;
      })
      .join("");

    // Small CSS-only bar chart for the streak-length distribution — reading
    // "0: 12 · 1-6: 3 · 7-29: 1 ..." as plain text made it hard to see at a
    // glance how the numbers relate to each other.
    const streakBuckets: Array<[string, number]> = [
      ["0", stats.streakDistribution.zero],
      ["1-6", stats.streakDistribution.d1to6],
      ["7-29", stats.streakDistribution.d7to29],
      ["30-59", stats.streakDistribution.d30to59],
      ["60-99", stats.streakDistribution.d60to99],
      ["100+", stats.streakDistribution.d100plus],
    ];
    const streakMax = Math.max(1, ...streakBuckets.map(([, n]) => n));
    const streakBarRows = streakBuckets
      .map(
        ([label, n]) =>
          `<div class="bar-row"><span class="bar-label">${label}d</span><span class="bar-track"><span class="bar-fill" style="width:${Math.round((n / streakMax) * 100)}%"></span></span><span class="bar-count">${n}</span></div>`
      )
      .join("");

    res.set("Content-Type", "text/html").send(`<!doctype html>
<html><head><meta charset="utf-8"><title>Together — Admin</title>
<style>
  body { font-family: system-ui, sans-serif; background: #f8f5f2; color: #2a2320; padding: 2rem; }
  h1 { margin-bottom: 1.5rem; }
  .section { margin-bottom: 2rem; }
  .section-title { font-size: 0.8rem; text-transform: uppercase; letter-spacing: 0.05em; color: #a1948c; font-weight: 700; margin: 0 0 0.75rem; }
  .cards { display: flex; gap: 1rem; flex-wrap: wrap; }
  .card { background: white; border-radius: 16px; padding: 1.25rem 1.5rem; box-shadow: 0 2px 8px rgba(0,0,0,0.06); min-width: 140px; }
  .card .value { font-size: 1.5rem; font-weight: 800; }
  .card .label { font-size: 0.8rem; color: #7a6f68; }
  .hero { display: flex; gap: 1rem; flex-wrap: wrap; margin-bottom: 2.5rem; }
  .hero .card { min-width: 170px; background: #2a2320; }
  .hero .card .value { font-size: 2.75rem; color: white; }
  .hero .card .label { color: #cbbfb7; font-weight: 600; }
  .barchart-card { background: white; border-radius: 16px; padding: 1.25rem 1.5rem; box-shadow: 0 2px 8px rgba(0,0,0,0.06); max-width: 480px; }
  .bar-row { display: flex; align-items: center; gap: 0.75rem; font-size: 0.85rem; }
  .bar-row + .bar-row { margin-top: 0.5rem; }
  .bar-label { width: 42px; flex-shrink: 0; color: #7a6f68; }
  .bar-track { flex: 1; background: #efe7e1; border-radius: 6px; height: 12px; overflow: hidden; }
  .bar-fill { display: block; height: 100%; background: #d9635a; border-radius: 6px; }
  .bar-count { width: 26px; flex-shrink: 0; text-align: right; font-weight: 700; }
  table { border-collapse: collapse; width: 100%; background: white; border-radius: 12px; overflow: hidden; }
  th, td { text-align: left; padding: 0.6rem 1rem; border-bottom: 1px solid #eee; font-size: 0.9rem; }
  th { background: #efe7e1; }
  .tools { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 1rem; align-items: start; margin-bottom: 2rem; }
  .tool { background: white; border-radius: 12px; padding: 1.25rem 1.5rem; }
  .tool h2 { margin-top: 0; }
  .tool form { display: flex; gap: 0.5rem; }
  .tool input { flex: 1; padding: 0.5rem 0.75rem; border: 1px solid #ddd; border-radius: 8px; font-size: 0.9rem; }
  .tool button { padding: 0.5rem 1rem; border: none; border-radius: 8px; background: #d9635a; color: white; font-weight: 700; cursor: pointer; }
  .tool button:disabled { opacity: 0.6; cursor: default; }
  .tool p { font-size: 0.85rem; margin: 0.75rem 0 0; }
  .tool p.ok { color: #2a7a4a; }
  .tool p.err { color: #c0392b; }
  .del-btn { padding: 0.3rem 0.7rem; border: none; border-radius: 6px; background: #c0392b; color: white; font-weight: 700; cursor: pointer; font-size: 0.8rem; }
  .del-btn:disabled { opacity: 0.6; cursor: default; }
</style></head>
<body>
  <h1>💗 Together — Admin</h1>
  <p><a href="/admin/advent" style="color:#cc3a3a;font-weight:700;">🎄 Adventni koledar →</a></p>

  <div class="hero">
    <div class="card"><div class="value">${stats.totalUsers}</div><div class="label">Uporabnikov</div></div>
    <div class="card"><div class="value">${stats.connectedCouples}</div><div class="label">Povezanih parov</div></div>
    <div class="card"><div class="value">${stats.activeThisWeek}</div><div class="label">Aktivnih ta teden</div></div>
    <div class="card"><div class="value">${stats.pwaInstalledCount}/${stats.totalUsers}</div><div class="label">Namestili na telefon</div></div>
  </div>

  <div class="section">
    <h2 class="section-title">Angažiranost</h2>
    <div class="cards">
      <div class="card"><div class="value">${stats.activeToday}</div><div class="label">Aktivnih danes</div></div>
      <div class="card"><div class="value">${stats.newThisWeek}</div><div class="label">Novih ta teden</div></div>
      <div class="card"><div class="value">${stats.totals.moods}</div><div class="label">Razpoloženj skupaj</div></div>
      <div class="card"><div class="value">${stats.totals.answers}</div><div class="label">Odgovorov skupaj</div></div>
      <div class="card"><div class="value">${stats.totals.completions}</div><div class="label">Izzivov opravljenih</div></div>
      <div class="card"><div class="value">${stats.totals.completedDates}/${stats.totals.plannedDates}</div><div class="label">Zmenkov</div></div>
      <div class="card"><div class="value">${stats.totals.wishlistItems}</div><div class="label">Želja na seznamih</div></div>
    </div>
  </div>

  <div class="section">
    <h2 class="section-title">Obvestila in jeziki</h2>
    <div class="cards">
      <div class="card"><div class="value">${stats.notificationsOptedIn}/${stats.totalUsers}</div><div class="label">Obvestila omogočena</div></div>
      <div class="card"><div class="value">${stats.usersWithPushSub}</div><div class="label">Naprave z obvestili</div></div>
      <div class="card"><div class="value" style="font-size:1.15rem">${Object.entries(stats.languageCounts).map(([l, n]) => `${l.toUpperCase()}: ${n}`).join(" · ") || "–"}</div><div class="label">Po jeziku</div></div>
    </div>
  </div>

  <div class="section">
    <h2 class="section-title">Rast in Temptico</h2>
    <div class="cards">
      <div class="card">
        <div class="value">${stats.milestonesTotal}</div>
        <div class="label">Doseženih mejnikov${milestoneBreakdown ? ` <span style="font-weight:400">(${milestoneBreakdown})</span>` : ""}</div>
      </div>
      <div class="card">
        <div class="value">${stats.tempticoClicksTotal}</div>
        <div class="label">Kliki na Temptico ponudbo${clicksBreakdown ? ` <span style="font-weight:400">(${clicksBreakdown})</span>` : ""}</div>
      </div>
      <div class="card">
        <div class="value">${stats.gamesPlayedTotal}</div>
        <div class="label">Iger igranih${gamesBreakdown ? ` <span style="font-weight:400">(${gamesBreakdown})</span>` : ""}</div>
      </div>
    </div>
  </div>

  <div class="section">
    <h2 class="section-title">Viri uporabnikov (QR kode, povezave)</h2>
    ${
      acquisitionRows
        ? `<table>
      <thead><tr><th>Vir</th><th>Ogledov</th><th>Registracij</th><th>Konverzija</th></tr></thead>
      <tbody>${acquisitionRows}</tbody>
    </table>`
        : `<p style="color:#7a6f68;font-size:0.9rem;">Še ni zabeleženih obiskov z označenim virom (npr. <code>?src=paket</code> na QR kodi). Ta razdelek se napolni takoj, ko nekdo prvič odpre povezavo s tem parametrom.</p>`
    }
  </div>

  <div class="section">
    <h2 class="section-title">Porazdelitev nizov (dni)</h2>
    <div class="barchart-card">${streakBarRows}</div>
  </div>
  <div class="section">
    <h2 class="section-title">Orodja</h2>
    <div class="tools">
      <div class="tool">
        <h2>Pošlji push obvestilo</h2>
        <p style="color:#7a6f68;font-size:0.85rem;margin:0 0 0.75rem;">Vsak prejme besedilo v jeziku svoje aplikacije. Prazen EN/HR dobi slovensko. Šteje samo, kdor ima na telefonu dovoljena obvestila.</p>
        <form id="broadcast-form" style="flex-direction: column; align-items: stretch;">
          ${(["sl", "hr", "en"] as const)
            .map(
              (l) => `<label style="font-weight:700;font-size:0.85rem;margin:0.25rem 0;">${l.toUpperCase()}${l === "sl" ? " (obvezno)" : ""}</label>
          <input type="text" id="broadcast-title-${l}" maxlength="80" placeholder="Naslov (privzeto: Together)" style="margin-bottom: 0.4rem;" />
          <textarea id="broadcast-body-${l}" maxlength="300" placeholder="Besedilo obvestila…" ${l === "sl" ? "required" : ""} rows="2" style="padding: 0.5rem 0.75rem; border: 1px solid #ddd; border-radius: 8px; font-size: 0.9rem; font-family: inherit; margin-bottom: 0.6rem; resize: vertical;"></textarea>`
            )
            .join("\n")}
          <label style="font-weight:700;font-size:0.85rem;margin:0.25rem 0;">Komu</label>
          <select id="broadcast-audience" style="padding:0.5rem;border:1px solid #ddd;border-radius:8px;margin-bottom:0.6rem;">
            <option value="all" data-count="${pushAll.length}">Vsem z obvestili (${pushAll.length}: ${pushByLang(pushAll)})</option>
            <option value="advent-not-joined" data-count="${pushAdvent.length}">Samo še neprijavljenim na advent (${pushAdvent.length}: ${pushByLang(pushAdvent)})</option>
          </select>
          <button type="submit">Pošlji</button>
        </form>
        <p id="broadcast-result"></p>
      </div>
      <div class="tool">
        <h2>Pošlji welcome email vsem</h2>
        <p style="margin:0 0 0.75rem;font-size:0.85rem;color:#7a6f68;">Vsak uporabnik ga dobi v svojem jeziku (SL/EN/HR). Uporabno za obstoječe račune, ki so se registrirali pred to funkcijo.</p>
        <button id="send-welcome-emails" type="button">Pošlji vsem (${stats.totalUsers})</button>
        <p id="welcome-email-result"></p>
      </div>
      <div class="tool">
        <h2>Pošlji obvestilo o igrah</h2>
        <p style="margin:0 0 0.75rem;font-size:0.85rem;color:#7a6f68;">Kratko push obvestilo o novi sekciji iger, vsakemu v njegovem jeziku (SL/EN/HR).</p>
        <button id="send-games-notification" type="button">Pošlji vsem (${stats.notificationsOptedIn})</button>
        <p id="games-notification-result"></p>
      </div>
      <div class="tool">
        <h2>Pošlji email o igrah</h2>
        <p style="margin:0 0 0.75rem;font-size:0.85rem;color:#7a6f68;">Email s predstavitvijo vseh 5 novih iger, vsakemu v njegovem jeziku (SL/EN/HR).</p>
        <button id="send-games-emails" type="button">Pošlji vsem (${stats.totalUsers})</button>
        <p id="games-email-result"></p>
      </div>
    </div>
  </div>
  <h2 style="display: flex; align-items: center; justify-content: space-between; gap: 0.75rem;">
    Vsi računi
    <button id="export-csv" style="padding: 0.4rem 0.9rem; border: none; border-radius: 8px; background: #2a2320; color: white; font-weight: 700; cursor: pointer; font-size: 0.85rem;">⬇ Izvozi CSV</button>
  </h2>
  <table>
    <thead><tr><th>Ime</th><th>E-pošta</th><th>Povezan/a</th><th>Vir</th><th>Registriran/a</th><th>Dejanja</th></tr></thead>
    <tbody>${rows}</tbody>
  </table>
  <h2 style="margin-top: 2rem;">Povratne informacije (${allFeedback.length})</h2>
  <table>
    <thead><tr><th>Kategorija</th><th>Od</th><th>Besedilo</th><th>Datum</th></tr></thead>
    <tbody>${feedbackRows || `<tr><td colspan="4" style="color:#7a6f68">Še ni povratnih informacij.</td></tr>`}</tbody>
  </table>
  <script>
    document.getElementById('broadcast-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const texts = {};
      for (const l of ['sl', 'hr', 'en']) {
        texts[l] = { title: document.getElementById('broadcast-title-' + l).value, body: document.getElementById('broadcast-body-' + l).value };
      }
      const sel = document.getElementById('broadcast-audience');
      const audience = sel.value;
      const count = sel.options[sel.selectedIndex].dataset.count;
      const preview = ['sl', 'hr', 'en'].map((l) => {
        const t = texts[l].body.trim() ? texts[l] : texts.sl;
        return l.toUpperCase() + ': "' + (t.title.trim() || 'Together') + '" ' + t.body.trim();
      }).join('\\n');
      if (!confirm('Poslati obvestilo ' + count + ' prejemnikom?\\n\\n' + preview)) return;
      const btn = e.target.querySelector('button');
      const result = document.getElementById('broadcast-result');
      btn.disabled = true;
      result.textContent = '';
      result.className = '';
      try {
        const res = await fetch('/api/admin/broadcast', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: ${JSON.stringify(key)}, texts, audience }),
        });
        const data = await res.json();
        if (res.ok) {
          result.textContent = 'Poslano ' + data.recipients + ' prejemnikom.';
          result.className = 'ok';
          e.target.reset();
        } else {
          result.textContent = data.error || 'Napaka';
          result.className = 'err';
        }
      } catch {
        result.textContent = 'Napaka pri povezavi';
        result.className = 'err';
      } finally {
        btn.disabled = false;
      }
    });
    document.getElementById('send-welcome-emails').addEventListener('click', async (e) => {
      if (!confirm('Poslati welcome email VSEM ${stats.totalUsers} registriranim uporabnikom, vsakemu v njegovem jeziku? Tega ni mogoče preklicati.')) return;
      const btn = e.target;
      const result = document.getElementById('welcome-email-result');
      btn.disabled = true;
      result.textContent = '';
      result.className = '';
      try {
        const res = await fetch('/api/admin/send-welcome-emails', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: ${JSON.stringify(key)} }),
        });
        const data = await res.json();
        if (res.ok) {
          result.textContent = 'Poslano ' + data.recipients + ' uporabnikom.';
          result.className = 'ok';
        } else {
          result.textContent = data.error || 'Napaka';
          result.className = 'err';
        }
      } catch {
        result.textContent = 'Napaka pri povezavi';
        result.className = 'err';
      } finally {
        btn.disabled = false;
      }
    });
    document.getElementById('send-games-notification').addEventListener('click', async (e) => {
      if (!confirm('Poslati push obvestilo o igrah VSEM uporabnikom z omogočenimi obvestili (${stats.notificationsOptedIn})? Vsak ga dobi v svojem jeziku.')) return;
      const btn = e.target;
      const result = document.getElementById('games-notification-result');
      btn.disabled = true;
      result.textContent = '';
      result.className = '';
      try {
        const res = await fetch('/api/admin/broadcast-games-notification', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: ${JSON.stringify(key)} }),
        });
        const data = await res.json();
        if (res.ok) {
          result.textContent = 'Poslano ' + data.recipients + ' uporabnikom.';
          result.className = 'ok';
        } else {
          result.textContent = data.error || 'Napaka';
          result.className = 'err';
        }
      } catch {
        result.textContent = 'Napaka pri povezavi';
        result.className = 'err';
      } finally {
        btn.disabled = false;
      }
    });
    document.getElementById('send-games-emails').addEventListener('click', async (e) => {
      if (!confirm('Poslati email o igrah VSEM ${stats.totalUsers} registriranim uporabnikom, vsakemu v njegovem jeziku? Tega ni mogoče preklicati.')) return;
      const btn = e.target;
      const result = document.getElementById('games-email-result');
      btn.disabled = true;
      result.textContent = '';
      result.className = '';
      try {
        const res = await fetch('/api/admin/send-games-announcement-emails', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: ${JSON.stringify(key)} }),
        });
        const data = await res.json();
        if (res.ok) {
          result.textContent = 'Poslano ' + data.recipients + ' uporabnikom.';
          result.className = 'ok';
        } else {
          result.textContent = data.error || 'Napaka';
          result.className = 'err';
        }
      } catch {
        result.textContent = 'Napaka pri povezavi';
        result.className = 'err';
      } finally {
        btn.disabled = false;
      }
    });
    document.querySelector('table tbody').addEventListener('click', async (e) => {
      const btn = e.target.closest('.del-btn');
      if (!btn) return;
      const email = btn.dataset.email;
      const name = btn.dataset.name;
      if (!confirm('Trajno izbrišem račun "' + name + '" (' + email + ')?\\n\\nTega dejanja ni mogoče razveljaviti.')) return;
      btn.disabled = true;
      btn.textContent = '...';
      try {
        const res = await fetch('/api/admin/delete-user', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ key: ${JSON.stringify(key)}, email }),
        });
        const data = await res.json();
        if (res.ok) {
          btn.closest('tr').remove();
        } else {
          alert(data.error || 'Napaka');
          btn.disabled = false;
          btn.textContent = 'Izbriši';
        }
      } catch {
        alert('Napaka pri povezavi');
        btn.disabled = false;
        btn.textContent = 'Izbriši';
      }
    });
    document.getElementById('export-csv').addEventListener('click', () => {
      const csvEscape = (s) => '"' + String(s).replace(/"/g, '""') + '"';
      const lines = ['Ime,E-pošta'];
      document.querySelectorAll('table tbody tr').forEach((tr) => {
        const cells = tr.querySelectorAll('td');
        const name = cells[0] ? cells[0].textContent.trim() : '';
        const email = cells[1] ? cells[1].textContent.trim() : '';
        lines.push(csvEscape(name) + ',' + csvEscape(email));
      });
      // Leading BOM so Excel opens the UTF-8 file with šumniki intact instead of mangling them.
      const blob = new Blob(['\\uFEFF' + lines.join('\\r\\n')], { type: 'text/csv;charset=utf-8;' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'together-racuni-' + new Date().toISOString().slice(0, 10) + '.csv';
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    });
  </script>
</body></html>`);
  }));

  app.get("/healthz", ah(async (_req, res) => {
    await db.execute(sql`select 1`);
    res.json({ ok: true });
  }));

  // Reports anything that reaches Express's error pipeline to Sentry (a
  // no-op chain when SENTRY_DSN isn't set), then falls through to our own
  // handler below so the client still gets the same JSON error response.
  Sentry.setupExpressErrorHandler(app);

  app.use((err: any, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error(err);
    res.status(500).json({ error: "Prišlo je do napake na strežniku" });
  });

  const isProd = process.env.NODE_ENV === "production";

  if (isProd) {
    const publicDir = path.resolve(__dirname, "../public");
    const indexPath = path.join(publicDir, "index.html");
    const { readFile } = await import("fs/promises");
    const indexHtmlTemplate = await readFile(indexPath, "utf-8");

    // Server-render Open Graph tags for invite links so link previews in
    // WhatsApp/Telegram/Facebook show the inviter's name.
    app.get("/invite/:code", async (req, res, next) => {
      try {
        const inviter = await getUserByConnectCode(req.params.code.toUpperCase());
        // The name is user-typed and lands inside HTML: escape it, and use
        // replacer functions so "$&" or "$1" in a name can't alter the output.
        const name = inviter ? escapeHtml(inviter.name) : "";
        const title = inviter ? `${name} te vabi na Together` : "Together — Ostanita povezana";
        const description = inviter
          ? `${name} te vabi, da se povežeta na Together in ostaneta bližje vsak dan.`
          : "Together je aplikacija za pare, ki jima pomaga ostati povezana vsak dan.";
        const html = indexHtmlTemplate
          .replace(/<title>.*?<\/title>/, () => `<title>${title}</title>`)
          .replace(/(<meta property="og:title" content=").*?(")/, (_m, a, b) => `${a}${title}${b}`)
          .replace(/(<meta property="og:description" content=").*?(")/, (_m, a, b) => `${a}${description}${b}`);
        res.set("Content-Type", "text/html").send(html);
      } catch (err) {
        next(err);
      }
    });

    app.use(express.static(publicDir));
    app.get("*", (_req, res) => {
      res.sendFile(indexPath);
    });
  }

  const port = Number(process.env.PORT) || 3210;
  const server = app.listen(port, () => {
    console.log(`[server] Together API running on http://localhost:${port}`);
  });

  startScheduler();

  // Render sends SIGTERM on deploy/restart: stop taking new work, let
  // in-flight requests finish, then exit — instead of being killed mid-send.
  const shutdown = (signal: string) => {
    console.log(`[server] ${signal} received, shutting down`);
    stopScheduler();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 10_000).unref();
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

process.on("unhandledRejection", (reason) => {
  console.error("[server] unhandled rejection:", reason);
  Sentry.captureException(reason);
});

main().catch(async (err) => {
  console.error("Fatal startup error:", err);
  Sentry.captureException(err);
  await Sentry.flush(2000).catch(() => {}); // give the event a moment to actually send before the process dies
  process.exit(1);
});
