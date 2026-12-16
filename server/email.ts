// Transactional email via Resend's HTTP API — plain fetch, no SDK dependency
// needed for a single call. Entirely opt-in: without RESEND_API_KEY set,
// sendWelcomeEmail silently no-ops (mirrors the VAPID-keys-optional pattern
// in push.ts), so local dev and any deploy that hasn't configured it yet
// behave exactly as before.

import { Sentry } from "./sentry.js";

const RESEND_API_URL = "https://api.resend.com/emails";
// The domain actually verified in Resend is the "together" subdomain, not
// bare temptico.com (DKIM/SPF records are published under
// resend._domainkey.together.temptico.com and send.together.temptico.com) —
// sending from the root domain gets rejected with a "domain not verified"
// error even though DNS looks fine, because Resend treats them as distinct.
const FROM_ADDRESS = "Together <hello@together.temptico.com>";
const APP_URL = "https://together.temptico.com";

type Lang = "sl" | "en" | "hr";

function normLang(lang: string): Lang {
  return lang === "en" || lang === "hr" ? lang : "sl";
}

const SUBJECTS: Record<Lang, string> = {
  sl: "Dobrodošli v Together 💞",
  en: "Welcome to Together 💞",
  hr: "Dobrodošli u Together 💞",
};

const COPY: Record<
  Lang,
  { greeting: string; intro: string; bullets: string[]; cta: string; tip: string; signoff: string }
> = {
  sl: {
    greeting: "Pozdravljeni",
    intro: "Veseli nas, da sta se odločila ostati še bolj povezana. Together vama vsak dan prinese:",
    bullets: [
      "🥰 Deljenje razpoloženja s partnerjem",
      "💬 Vprašanje dneva za pogovor",
      "🏆 Majhen skupen izziv",
    ],
    cta: "Odpri Together",
    tip: "Nasvet: za najboljšo izkušnjo (in da obvestila sploh delujejo) si aplikacijo namestita na domači zaslon telefona — ob prvem odprtju vaju bomo vodili skozi to.",
    signoff: "Lep pozdrav,<br>ekipa Temptico",
  },
  en: {
    greeting: "Hi",
    intro: "We're glad you've decided to stay even more connected. Every day, Together brings you:",
    bullets: ["🥰 Sharing your mood with your partner", "💬 A question of the day to talk about", "🏆 A small shared challenge"],
    cta: "Open Together",
    tip: "Tip: for the best experience (and so notifications actually work), install the app to your phone's home screen — we'll walk you through it the first time you open it.",
    signoff: "Best,<br>the Temptico team",
  },
  hr: {
    greeting: "Pozdrav",
    intro: "Drago nam je što ste odlučili ostati još povezaniji. Together vam svaki dan donosi:",
    bullets: ["🥰 Dijeljenje raspoloženja s partnerom", "💬 Pitanje dana za razgovor", "🏆 Mali zajednički izazov"],
    cta: "Otvori Together",
    tip: "Savjet: za najbolje iskustvo (i da obavijesti uopće rade) instalirajte aplikaciju na početni zaslon telefona — provest ćemo vas kroz to kod prvog otvaranja.",
    signoff: "Lijep pozdrav,<br>tim Temptico",
  },
};

function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] as string));
}

function welcomeHtml(name: string, lang: Lang): string {
  const c = COPY[lang];
  const safeName = escapeHtml(name);
  return `<!doctype html>
<html><body style="margin:0;padding:0;background:#f8f5f2;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f8f5f2;padding:32px 16px;">
    <tr><td align="center">
      <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px;width:100%;background:#ffffff;border-radius:24px;overflow:hidden;">
        <tr><td style="background:linear-gradient(135deg,#ff6b6b 0%,#ffa94d 100%);padding:40px 32px;text-align:center;">
          <div style="font-size:40px;line-height:1;">💞</div>
          <div style="color:#ffffff;font-size:22px;font-weight:800;margin-top:8px;">Together</div>
        </td></tr>
        <tr><td style="padding:32px;">
          <p style="margin:0 0 16px;font-size:18px;font-weight:800;color:#2a2320;">${c.greeting}, ${safeName}! 👋</p>
          <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#4a3f3a;">${c.intro}</p>
          <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
            ${c.bullets.map((b) => `<tr><td style="padding:4px 0;font-size:14px;color:#4a3f3a;">${b}</td></tr>`).join("")}
          </table>
          <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
            <tr><td style="border-radius:999px;background:#ff6b6b;">
              <a href="${APP_URL}" style="display:inline-block;padding:14px 32px;font-size:15px;font-weight:800;color:#ffffff;text-decoration:none;">${c.cta}</a>
            </td></tr>
          </table>
          <p style="margin:0;padding:16px;background:#f8f5f2;border-radius:16px;font-size:13px;line-height:1.5;color:#7a6f68;">${c.tip}</p>
        </td></tr>
        <tr><td style="padding:24px 32px;border-top:1px solid #eee;">
          <p style="margin:0;font-size:13px;line-height:1.6;color:#7a6f68;">${c.signoff}</p>
          <p style="margin:12px 0 0;font-size:11px;color:#b0a59d;">Enigma 101 global j.d.o.o. · info@temptico.com</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

let warnedMissingKey = false;

async function sendEmail(to: string, subject: string, html: string, logLabel: string) {
  const apiKey = process.env.RESEND_API_KEY;
  if (!apiKey) {
    if (!warnedMissingKey) {
      console.log("[email] No RESEND_API_KEY set, emails disabled.");
      warnedMissingKey = true;
    }
    return;
  }
  try {
    const res = await fetch(RESEND_API_URL, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ from: FROM_ADDRESS, to: [to], subject, html }),
    });
    if (!res.ok) {
      const body = await res.text().catch(() => "");
      console.warn(`[email] Resend API error (${logLabel}):`, res.status, body);
      // Login codes go out this way, so a silent Resend failure looks like
      // "nobody can log in" with nothing to go on — make it visible.
      Sentry.captureMessage(`Resend API error (${logLabel}): ${res.status}`, { level: "error", extra: { body } });
    }
  } catch (err) {
    console.warn(`[email] Failed to send ${logLabel} email:`, err);
    Sentry.captureException(err, { tags: { area: "email", logLabel } });
  }
}

export async function sendWelcomeEmail(to: string, name: string, language: string) {
  const lang = normLang(language);
  await sendEmail(to, SUBJECTS[lang], welcomeHtml(name, lang), "welcome");
}

const CONNECT_REMINDER_SUBJECTS: Record<Lang, string> = {
  sl: "Tvoja koda za povezavo te čaka 💕",
  en: "Your connect code is waiting 💕",
  hr: "Tvoj kod za povezivanje te čeka 💕",
};

const CONNECT_REMINDER_COPY: Record<
  Lang,
  CodeEmailCopy & { invite: InviteCopy }
> = {
  sl: {
    greeting: "Pozdravljeni",
    intro: "Opazili smo, da se še nista povezala s partnerjem. Najhitreje gre s povabilom — pošlji ga partnerju, in ko ga odpre, sta povezana.",
    invite: {
      cta: "Pošlji povabilo po WhatsAppu",
      linkLabel: "Ali kopiraj povezavo in jo pošlji kakor koli:",
      message: "{name} te vabi na Together 💕 Poveživa se: {url}",
    },
    codeLabel: "Ali pa naj partner v aplikaciji vnese kodo",
    cta: "Odpri Together",
    tip: "Partner v aplikaciji odpre zavihek za povezavo in vnese to kodo — takoj bosta povezana in bosta lahko začela deliti razpoloženja, vprašanja in zmenke.",
    signoff: "Lep pozdrav,<br>ekipa Temptico",
  },
  en: {
    greeting: "Hi",
    intro: "We noticed you haven't connected with your partner yet. The quickest way is an invite — send it to your partner, and once they open it, you're connected.",
    invite: {
      cta: "Send the invite on WhatsApp",
      linkLabel: "Or copy the link and send it any way you like:",
      message: "{name} invites you to Together 💕 Let's connect: {url}",
    },
    codeLabel: "Or your partner can enter this code in the app",
    cta: "Open Together",
    tip: "Your partner opens the connect tab in the app and enters this code — you'll be linked right away and can start sharing moods, questions, and dates.",
    signoff: "Best,<br>the Temptico team",
  },
  hr: {
    greeting: "Pozdrav",
    intro: "Primijetili smo da se još niste povezali s partnerom. Najbrže ide s pozivnicom — pošalji je partneru, i kad je otvori, povezani ste.",
    invite: {
      cta: "Pošalji pozivnicu na WhatsApp",
      linkLabel: "Ili kopiraj poveznicu i pošalji je kako god želiš:",
      message: "{name} te poziva na Together 💕 Povežimo se: {url}",
    },
    codeLabel: "Ili neka partner u aplikaciji upiše kod",
    cta: "Otvori Together",
    tip: "Partner u aplikaciji otvori karticu za povezivanje i unese ovaj kod — odmah ćete biti povezani i moći ćete dijeliti raspoloženja, pitanja i spojeve.",
    signoff: "Lijep pozdrav,<br>tim Temptico",
  },
};

type CodeEmailCopy = { greeting: string; intro: string; codeLabel: string; cta: string; tip: string; signoff: string };
type InviteCopy = { cta: string; linkLabel: string; message: string };

// The connect reminder leads with the partner invite link (one tap to send it
// on WhatsApp, or copy it); the code below stays as the fallback.
function inviteBlockHtml(name: string, code: string, copy: InviteCopy): string {
  const url = `${APP_URL}/invite/${encodeURIComponent(code)}`;
  const message = copy.message.replace("{name}", name).replace("{url}", url);
  const waUrl = `https://wa.me/?text=${encodeURIComponent(message)}`;
  return `<table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 16px;">
            <tr><td style="border-radius:999px;background:#25d366;">
              <a href="${escapeHtml(waUrl)}" style="display:inline-block;padding:14px 28px;font-size:15px;font-weight:800;color:#ffffff;text-decoration:none;">${copy.cta}</a>
            </td></tr>
          </table>
          <p style="margin:0 0 6px;font-size:13px;color:#7a6f68;">${copy.linkLabel}</p>
          <p style="margin:0 0 24px;padding:12px 14px;background:#f8f5f2;border-radius:12px;font-size:14px;font-weight:700;word-break:break-all;"><a href="${escapeHtml(url)}" style="color:#ff6b6b;text-decoration:none;">${escapeHtml(url)}</a></p>`;
}

// Shared by both emails that show the recipient a prominent code (connect
// reminder and login code) — same card, different copy/emoji/code.
function codeEmailHtml(name: string, code: string, copy: CodeEmailCopy, emoji: string, invite?: InviteCopy): string {
  const safeName = escapeHtml(name);
  const safeCode = escapeHtml(code);
  return `<!doctype html>
<html><body style="margin:0;padding:0;background:#f8f5f2;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f8f5f2;padding:32px 16px;">
    <tr><td align="center">
      <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px;width:100%;background:#ffffff;border-radius:24px;overflow:hidden;">
        <tr><td style="background:linear-gradient(135deg,#ff6b6b 0%,#ffa94d 100%);padding:40px 32px;text-align:center;">
          <div style="font-size:40px;line-height:1;">${emoji}</div>
          <div style="color:#ffffff;font-size:22px;font-weight:800;margin-top:8px;">Together</div>
        </td></tr>
        <tr><td style="padding:32px;">
          <p style="margin:0 0 16px;font-size:18px;font-weight:800;color:#2a2320;">${copy.greeting}, ${safeName}! 👋</p>
          <p style="margin:0 0 20px;font-size:15px;line-height:1.6;color:#4a3f3a;">${copy.intro}</p>
          ${invite ? inviteBlockHtml(name, code, invite) : ""}
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:0 0 20px;">
            <tr><td style="padding:20px;background:#f8f5f2;border-radius:16px;text-align:center;">
              <div style="font-size:11px;font-weight:700;letter-spacing:0.05em;text-transform:uppercase;color:#a1948c;margin-bottom:8px;">${copy.codeLabel}</div>
              <div style="font-size:28px;font-weight:800;letter-spacing:0.1em;color:#2a2320;">${safeCode}</div>
            </td></tr>
          </table>
          <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
            <tr><td style="border-radius:999px;background:#ff6b6b;">
              <a href="${APP_URL}" style="display:inline-block;padding:14px 32px;font-size:15px;font-weight:800;color:#ffffff;text-decoration:none;">${copy.cta}</a>
            </td></tr>
          </table>
          <p style="margin:0;padding:16px;background:#f8f5f2;border-radius:16px;font-size:13px;line-height:1.5;color:#7a6f68;">${copy.tip}</p>
        </td></tr>
        <tr><td style="padding:24px 32px;border-top:1px solid #eee;">
          <p style="margin:0;font-size:13px;line-height:1.6;color:#7a6f68;">${copy.signoff}</p>
          <p style="margin:12px 0 0;font-size:11px;color:#b0a59d;">Enigma 101 global j.d.o.o. · info@temptico.com</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

export async function sendConnectReminderEmail(to: string, name: string, connectCode: string, language: string) {
  const lang = normLang(language);
  const copy = CONNECT_REMINDER_COPY[lang];
  const html = codeEmailHtml(name, connectCode, copy, "💌", copy.invite);
  await sendEmail(to, CONNECT_REMINDER_SUBJECTS[lang], html, "connect-reminder");
}

const LOGIN_CODE_SUBJECTS: Record<Lang, string> = {
  sl: "Tvoja koda za prijavo",
  en: "Your login code",
  hr: "Tvoj kod za prijavu",
};

const LOGIN_CODE_COPY: Record<Lang, CodeEmailCopy> = {
  sl: {
    greeting: "Pozdravljeni",
    intro: "Tukaj je tvoja koda za prijavo v Together. Velja 10 minut in jo lahko uporabiš samo enkrat.",
    codeLabel: "Koda za prijavo",
    cta: "Odpri Together",
    tip: "Če te prijave nisi zahteval/a ti, lahko to sporočilo brez skrbi prezreš — brez kode se nihče ne more prijaviti v tvoj račun.",
    signoff: "Lep pozdrav,<br>ekipa Temptico",
  },
  en: {
    greeting: "Hi",
    intro: "Here's your login code for Together. It's valid for 10 minutes and can only be used once.",
    codeLabel: "Login code",
    cta: "Open Together",
    tip: "If you didn't request this, you can safely ignore this email — no one can log into your account without the code.",
    signoff: "Best,<br>the Temptico team",
  },
  hr: {
    greeting: "Pozdrav",
    intro: "Evo tvog koda za prijavu u Together. Vrijedi 10 minuta i može se koristiti samo jednom.",
    codeLabel: "Kod za prijavu",
    cta: "Otvori Together",
    tip: "Ako ovu prijavu nisi zatražio/la ti, slobodno zanemari ovu poruku — nitko se ne može prijaviti u tvoj račun bez koda.",
    signoff: "Lijep pozdrav,<br>tim Temptico",
  },
};

export async function sendLoginCodeEmail(to: string, name: string, code: string, language: string) {
  const lang = normLang(language);
  const html = codeEmailHtml(name, code, LOGIN_CODE_COPY[lang], "🔐");
  await sendEmail(to, LOGIN_CODE_SUBJECTS[lang], html, "login-code");
}

const GAMES_ANNOUNCEMENT_SUBJECTS: Record<Lang, string> = {
  sl: "Nova sekcija: Igre za vaju 🎮",
  en: "New: Games for you two 🎮",
  hr: "Nova značajka: Igre za vas 🎮",
};

const GAMES_ANNOUNCEMENT_COPY: Record<
  Lang,
  { greeting: string; intro: string; bullets: string[]; cta: string; tip: string; signoff: string }
> = {
  sl: {
    greeting: "Pozdravljeni",
    intro:
      "Dodali smo novo sekcijo iger — kratke, zabavne igre, ki jih igrata vsak na svojem telefonu, nato pa primerjata odgovore. Na voljo je sedem iger:",
    bullets: [
      "🙊 <strong>Never Have I Ever</strong> — priznajta, česa (ne)sta počela.",
      "🔥 <strong>Never Have I Ever (Spicy)</strong> — bolj drzna različica, samo za 18+.",
      "⚖️ <strong>This or That</strong> — izbirata med dvema možnostma in odkrijeta, kako podobna sta si.",
      "🤔 <strong>Would You Rather</strong> — zabavne dileme o vajinem odnosu.",
      "💞 <strong>Know Your Partner</strong> — preverita, kako dobro poznata drug drugega.",
      "✍️ <strong>Finish the Sentence</strong> — dokončajta stavke o vaju in primerjajta odgovore.",
      "😜 <strong>Brutally Honest</strong> — šaljiva, iskrena vprašanja drug o drugem.",
    ],
    cta: "Odpri Together",
    tip: "Najdeta jih na domači strani, tik pod dnevnim izzivom.",
    signoff: "Lep pozdrav,<br>ekipa Temptico",
  },
  en: {
    greeting: "Hi",
    intro:
      "We've added a new Games section — short, fun games you each play on your own phone, then compare your answers. Seven games are available:",
    bullets: [
      "🙊 <strong>Never Have I Ever</strong> — confess what you have (or haven't) done.",
      "🔥 <strong>Never Have I Ever (Spicy)</strong> — a bolder edition, for 18+ only.",
      "⚖️ <strong>This or That</strong> — pick between two options and see how alike you are.",
      "🤔 <strong>Would You Rather</strong> — fun dilemmas about your relationship.",
      "💞 <strong>Know Your Partner</strong> — test how well you really know each other.",
      "✍️ <strong>Finish the Sentence</strong> — complete sentences about the two of you and compare.",
      "😜 <strong>Brutally Honest</strong> — playful, honest questions about each other.",
    ],
    cta: "Open Together",
    tip: "You'll find them on the home screen, right below the Daily Challenge.",
    signoff: "Best,<br>the Temptico team",
  },
  hr: {
    greeting: "Pozdrav",
    intro:
      "Dodali smo novu sekciju igara — kratke, zabavne igre koje igrate svako na svom telefonu, a zatim usporedite odgovore. Dostupno je sedam igara:",
    bullets: [
      "🙊 <strong>Never Have I Ever</strong> — priznajte što (ni)ste radili.",
      "🔥 <strong>Never Have I Ever (Spicy)</strong> — smjelija verzija, samo za 18+.",
      "⚖️ <strong>This or That</strong> — birajte između dvije opcije i otkrijte koliko ste slični.",
      "🤔 <strong>Would You Rather</strong> — zabavne dileme o vašoj vezi.",
      "💞 <strong>Know Your Partner</strong> — provjerite koliko dobro poznajete jedno drugo.",
      "✍️ <strong>Finish the Sentence</strong> — dovršite rečenice o vama i usporedite odgovore.",
      "😜 <strong>Brutally Honest</strong> — šaljiva, iskrena pitanja jedno o drugome.",
    ],
    cta: "Otvori Together",
    tip: "Pronaći ćete ih na početnom zaslonu, odmah ispod dnevnog izazova.",
    signoff: "Lijep pozdrav,<br>tim Temptico",
  },
};

// Same card layout as welcomeHtml, but with a bullets list describing each
// game instead of the generic feature list — bullets already carry their
// own <strong> tags so they're inserted as trusted HTML, not escaped text.
function gamesAnnouncementHtml(name: string, lang: Lang): string {
  const c = GAMES_ANNOUNCEMENT_COPY[lang];
  const safeName = escapeHtml(name);
  return `<!doctype html>
<html><body style="margin:0;padding:0;background:#f8f5f2;font-family:-apple-system,'Segoe UI',Roboto,Arial,sans-serif;">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f8f5f2;padding:32px 16px;">
    <tr><td align="center">
      <table role="presentation" width="480" cellpadding="0" cellspacing="0" style="max-width:480px;width:100%;background:#ffffff;border-radius:24px;overflow:hidden;">
        <tr><td style="background:linear-gradient(135deg,#ff6b6b 0%,#ffa94d 100%);padding:40px 32px;text-align:center;">
          <div style="font-size:40px;line-height:1;">🎮</div>
          <div style="color:#ffffff;font-size:22px;font-weight:800;margin-top:8px;">Together</div>
        </td></tr>
        <tr><td style="padding:32px;">
          <p style="margin:0 0 16px;font-size:18px;font-weight:800;color:#2a2320;">${c.greeting}, ${safeName}! 👋</p>
          <p style="margin:0 0 16px;font-size:15px;line-height:1.6;color:#4a3f3a;">${c.intro}</p>
          <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
            ${c.bullets.map((b) => `<tr><td style="padding:5px 0;font-size:14px;line-height:1.5;color:#4a3f3a;">${b}</td></tr>`).join("")}
          </table>
          <table role="presentation" cellpadding="0" cellspacing="0" style="margin:0 0 24px;">
            <tr><td style="border-radius:999px;background:#ff6b6b;">
              <a href="${APP_URL}" style="display:inline-block;padding:14px 32px;font-size:15px;font-weight:800;color:#ffffff;text-decoration:none;">${c.cta}</a>
            </td></tr>
          </table>
          <p style="margin:0;padding:16px;background:#f8f5f2;border-radius:16px;font-size:13px;line-height:1.5;color:#7a6f68;">${c.tip}</p>
        </td></tr>
        <tr><td style="padding:24px 32px;border-top:1px solid #eee;">
          <p style="margin:0;font-size:13px;line-height:1.6;color:#7a6f68;">${c.signoff}</p>
          <p style="margin:12px 0 0;font-size:11px;color:#b0a59d;">Enigma 101 global j.d.o.o. · info@temptico.com</p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body></html>`;
}

export async function sendGamesAnnouncementEmail(to: string, name: string, language: string) {
  const lang = normLang(language);
  await sendEmail(to, GAMES_ANNOUNCEMENT_SUBJECTS[lang], gamesAnnouncementHtml(name, lang), "games-announcement");
}

const ADVENT_REWARD_SUBJECTS: Record<Lang, string> = {
  sl: "Vajino darilo iz adventnega koledarja 🎁",
  en: "Your advent calendar gift 🎁",
  hr: "Vaš dar iz adventskog kalendara 🎁",
};

const ADVENT_REWARD_COPY: Record<Lang, CodeEmailCopy> = {
  sl: {
    greeting: "Čestitamo",
    intro: "Skupaj sta opravila 10 dni adventnega koledarja. Za nagrado vama podarjamo 20 % popust v trgovini Temptico:",
    codeLabel: "Koda za popust",
    cta: "Odpri Together",
    tip: "Kodo vnesita ob nakupu na temptico.com. Velja za en nakup.",
    signoff: "Lepe praznike,<br>ekipa Temptico",
  },
  en: {
    greeting: "Congratulations",
    intro: "You've completed 10 days of the advent calendar together. As a thank-you, here's 20% off at the Temptico shop:",
    codeLabel: "Discount code",
    cta: "Open Together",
    tip: "Enter the code at checkout on temptico.com. It's valid for one purchase.",
    signoff: "Happy holidays,<br>the Temptico team",
  },
  hr: {
    greeting: "Čestitamo",
    intro: "Zajedno ste odradili 10 dana adventskog kalendara. Kao nagradu poklanjamo vam 20 % popusta u trgovini Temptico:",
    codeLabel: "Kod za popust",
    cta: "Otvori Together",
    tip: "Kod unesite pri kupnji na temptico.com. Vrijedi za jednu kupnju.",
    signoff: "Sretni blagdani,<br>tim Temptico",
  },
};

export async function sendAdventRewardEmail(to: string, name: string, code: string, language: string) {
  const lang = normLang(language);
  const html = codeEmailHtml(name, code, ADVENT_REWARD_COPY[lang], "🎁");
  await sendEmail(to, ADVENT_REWARD_SUBJECTS[lang], html, "advent-reward");
}

// Advent calendar: tells the admin (ADMIN_EMAIL) that the pool of discount
// codes is running low or empty, so couples never wait long for their gift.
// Without ADMIN_EMAIL it only logs.
export async function sendAdventPoolAlert(remaining: number, waiting: boolean) {
  const to = process.env.ADMIN_EMAIL;
  const subject = waiting
    ? "Together: zmanjkalo je kod za adventni koledar – par čaka na darilo"
    : remaining === 0
      ? "Together: porabljena je zadnja koda za adventni koledar"
      : `Together: ostalo je še ${remaining} kod za adventni koledar`;
  if (!to) {
    console.warn(`[advent] ${subject} (set ADMIN_EMAIL to get this by email)`);
    return;
  }
  const html = `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#3b2f2a">
<p><strong>${subject}</strong></p>
<p>${
    waiting
      ? "Vsaj en par je opravil 10 dni, a v bazenu ni več prostih kod. Ko dodaš nove, jih bodo pari, ki čakajo, dobili samodejno (v aplikaciji in po e-pošti)."
      : `V bazenu adventnega koledarja je ostalo še <strong>${remaining}</strong> prostih kod za popust.`
  }</p>
<p>Kaj narediti: v Shopifyju dodaj nove kode v adventni popust (npr. »Together advent 2026 (20 %)«) in iste kode prilepi v
<a href="${APP_URL}/admin/advent">administracijo koledarja</a> (razdelek »Kode za popust«).</p>
</div>`;
  await sendEmail(to, subject, html, "advent-pool-alert");
}
