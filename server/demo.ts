// Demo couple for screen recordings and presentations: a secret link
// (/demo?k=DEMO_TOKEN) signs the browser in as "Ana", already connected to
// "Luka", with a week of believable activity. Every visit wipes the pair and
// builds it again, so whatever a recording clicks never piles up.
//
// The pair is recognised by its email domain (demoUser.ts): it gets the whole
// advent calendar in a year of its own (advent.ts), and nothing is emailed.

import { timingSafeEqual } from "crypto";
import { and, eq } from "drizzle-orm";
import { db } from "./db.js";
import * as storage from "./storage.js";
import { ADVENT_DEMO_YEAR } from "./advent.js";
import { DEMO_EMAIL_DOMAIN } from "./demoUser.js";
import {
  adventCompletions,
  adventMessages,
  adventParticipants,
  adventRewardCodes,
  loveNotes,
  moods,
  wishlistItems,
  type User,
} from "../shared/schema.js";
import { QUIZ_QUESTIONS, type CoupleType } from "../shared/coupleQuiz.js";

type Lang = "sl" | "en" | "hr";

const EMAIL_A = `ana@${DEMO_EMAIL_DOMAIN}`;
const EMAIL_B = `luka@${DEMO_EMAIL_DOMAIN}`;
export const DEMO_REWARD_CODE = "TOGETHER-DEMO";

// Days the demo couple has already opened: one short of the reward, so a
// recording can open the next door and get the finale.
const ADVENT_DONE_DAYS = 9;

const TEXT: Record<Lang, {
  notesForAna: string[];
  readNotesForAna: string[];
  notesForLuka: string[];
  bucket: string[];
  bucketDone: number[];
  upcomingDate: [string, string];
  pastDate: [string, string];
  adventMessage: string;
}> = {
  sl: {
    notesForAna: [
      "Rad te imam, ker se smejiš tudi mojim slabim šalam 😄",
      "Najlepši spomin z nama je sončni zahod na Piranu.",
      "Obožujem, ko mi zjutraj skuhaš kavo.",
      "Komaj čakam najino naslednje potovanje ✈️",
    ],
    readNotesForAna: ["Hvala, ker si vedno ob meni.", "S tabo je vsak dan lepši ❤️"],
    notesForLuka: ["Rada te imam, ker me vedno nasmejiš.", "Hvala za vse male pozornosti 💛"],
    bucket: [
      "Polet z balonom 🎈",
      "Piknik pod zvezdami",
      "Skupaj teči 10 km",
      "Vikend v hribih brez telefonov",
      "Naučiva se plesati salso",
      "Kuharski tečaj za dva",
    ],
    bucketDone: [1, 3],
    upcomingDate: ["Večerja ob svečah", "Domača večerja, glasba in sveče."],
    pastDate: ["Pohod na Šmarno goro", "Jutranji pohod in zajtrk na vrhu."],
    adventMessage: "Komaj čakam, da odpreva naslednja vratca skupaj ❤️",
  },
  en: {
    notesForAna: [
      "I love you because you laugh at my bad jokes 😄",
      "My favourite memory of us is that sunset by the sea.",
      "I adore it when you make me coffee in the morning.",
      "I can't wait for our next trip ✈️",
    ],
    readNotesForAna: ["Thank you for always being there.", "Every day is better with you ❤️"],
    notesForLuka: ["I love you because you always make me smile.", "Thank you for all the little things 💛"],
    bucket: [
      "Hot air balloon ride 🎈",
      "Picnic under the stars",
      "Run 10 km together",
      "A phone-free weekend in the mountains",
      "Learn to dance salsa",
      "Cooking class for two",
    ],
    bucketDone: [1, 3],
    upcomingDate: ["Candlelight dinner", "Dinner at home, music and candles."],
    pastDate: ["Morning hike", "An early hike and breakfast at the top."],
    adventMessage: "Can't wait to open the next door together ❤️",
  },
  hr: {
    notesForAna: [
      "Volim te jer se smiješ i mojim lošim šalama 😄",
      "Najljepša uspomena s nama je zalazak sunca na moru.",
      "Obožavam kad mi ujutro skuhaš kavu.",
      "Jedva čekam naše sljedeće putovanje ✈️",
    ],
    readNotesForAna: ["Hvala ti što si uvijek uz mene.", "S tobom je svaki dan ljepši ❤️"],
    notesForLuka: ["Volim te jer me uvijek nasmiješ.", "Hvala ti za sve male pažnje 💛"],
    bucket: [
      "Let balonom 🎈",
      "Piknik pod zvijezdama",
      "Zajedno istrčati 10 km",
      "Vikend u planinama bez mobitela",
      "Naučiti plesati salsu",
      "Tečaj kuhanja za dvoje",
    ],
    bucketDone: [1, 3],
    upcomingDate: ["Večera uz svijeće", "Večera kod kuće, glazba i svijeće."],
    pastDate: ["Jutarnji izlet u planine", "Rani uspon i doručak na vrhu."],
    adventMessage: "Jedva čekam da zajedno otvorimo sljedeća vrata ❤️",
  },
};

// Ana leans cozy, Luka a mix — a believable, high match.
const QUIZ_A: CoupleType[] = ["cozy", "cozy", "deep", "cozy", "playful", "cozy", "deep", "cozy", "cozy", "playful"];
const QUIZ_B: CoupleType[] = ["cozy", "playful", "deep", "cozy", "playful", "adventure", "cozy", "cozy", "playful", "playful"];

function quizAnswers(types: CoupleType[]): number[] {
  return QUIZ_QUESTIONS.map((q, i) => Math.max(0, q.options.findIndex((o) => o.type === types[i % types.length])));
}

export function demoTokenMatches(given: unknown): boolean {
  const expected = process.env.DEMO_TOKEN;
  if (!expected || expected.length < 12 || typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}

function daysAgo(n: number, hour = 12): Date {
  const d = new Date();
  d.setDate(d.getDate() - n);
  d.setHours(hour, 0, 0, 0);
  return d;
}

async function removeDemoUser(email: string) {
  const user = await storage.getUserByEmail(email);
  if (!user) return;
  await db.delete(adventParticipants).where(eq(adventParticipants.userId, user.id));
  await db.delete(adventCompletions).where(eq(adventCompletions.userId, user.id));
  await db.delete(adventMessages).where(eq(adventMessages.userId, user.id));
  await storage.deleteUserAccount(user);
}

// Wipes the demo pair and builds it again. Returns Ana, the one the browser
// signs in as.
export async function resetDemoCouple(lang: Lang): Promise<User> {
  await removeDemoUser(EMAIL_A);
  await removeDemoUser(EMAIL_B);
  const text = TEXT[lang];

  let ana = await storage.createUser("Ana", EMAIL_A, lang);
  let luka = await storage.createUser("Luka", EMAIL_B, lang);
  await storage.connectPartner(ana.id, luka.connectCode);
  const anniversary = daysAgo(3 * 365 + 40).toISOString().slice(0, 10);
  // Luka's birthday a week from now, so it shows among upcoming dates.
  const birthday = daysAgo(-7);
  const lukaBirthday = `1994-${String(birthday.getMonth() + 1).padStart(2, "0")}-${String(birthday.getDate()).padStart(2, "0")}`;
  ana = await storage.updateUser(ana.id, { anniversaryDate: anniversary, birthday: "1996-03-12", notificationsEnabled: false });
  luka = await storage.updateUser(luka.id, { anniversaryDate: anniversary, birthday: lukaBirthday, notificationsEnabled: false });

  // A week of moods for both (a streak), Luka's today too; Ana's today is
  // left open so a recording can pick one.
  const anaLevels = [4, 5, 4, 3, 5, 4];
  const lukaLevels = [5, 4, 4, 4, 5, 5, 4];
  await db.insert(moods).values([
    ...anaLevels.map((level, i) => ({ userId: ana.id, level, date: storage.localDateKey(daysAgo(i + 1)), createdAt: daysAgo(i + 1, 9) })),
    ...lukaLevels.map((level, i) => ({ userId: luka.id, level, date: storage.localDateKey(daysAgo(i)), createdAt: daysAgo(i, 8) })),
  ]);

  // Today's challenge: accepted, not done yet.
  const today = storage.todayStr();
  const challenge = await storage.resolveDailyChallenge(ana, today);
  if (challenge && !challenge.isCustom) await storage.acceptChallenge(ana.id, challenge.id, challenge.date);
  await storage.resolveDailyQuestion(ana, today);

  // "Thinking of you" hearts from Luka.
  for (let i = 0; i < 3; i++) await storage.sendLoveTap(luka);

  // Love jar: notes waiting for Ana, two she drew on earlier days, and two
  // of hers waiting for Luka.
  await db.insert(loveNotes).values([
    ...text.notesForAna.map((t, i) => ({ fromUserId: luka.id, toUserId: ana.id, text: t, createdAt: daysAgo(5 - i) })),
    ...text.readNotesForAna.map((t, i) => ({
      fromUserId: luka.id,
      toUserId: ana.id,
      text: t,
      createdAt: daysAgo(8 - i),
      drawnAt: daysAgo(3 - i * 2, 20),
    })),
    ...text.notesForLuka.map((t, i) => ({ fromUserId: ana.id, toUserId: luka.id, text: t, createdAt: daysAgo(2 - i) })),
  ]);

  await storage.saveQuizAnswers(ana.id, quizAnswers(QUIZ_A));
  await storage.saveQuizAnswers(luka.id, quizAnswers(QUIZ_B));

  // Bucket list, a couple of items already ticked off.
  const coupleKey = storage.coupleKeyFor(ana);
  await db.insert(wishlistItems).values(
    text.bucket.map((t, i) => {
      const done = text.bucketDone.includes(i);
      return {
        coupleKey,
        createdBy: i % 2 ? luka.id : ana.id,
        text: t,
        completed: done,
        completedAt: done ? daysAgo(10 + i) : null,
        completedBy: done ? (i % 2 ? ana.id : luka.id) : null,
        createdAt: daysAgo(30 - i),
      };
    })
  );

  // One date coming up, one already behind them.
  const upcoming = daysAgo(-3, 19);
  await storage.createCustomPlannedDate(luka.id, text.upcomingDate[0], text.upcomingDate[1], upcoming, undefined);
  const past = await storage.createCustomPlannedDate(ana.id, text.pastDate[0], text.pastDate[1], daysAgo(12, 9), undefined);
  await storage.updatePlannedDate(past.id, ana, { completed: true });

  // Advent: joined, the first days done, a hidden note from Luka behind
  // the next door, and a placeholder code waiting in the demo pool.
  await db.insert(adventParticipants).values({ userId: ana.id, year: ADVENT_DEMO_YEAR, joinedAt: daysAgo(ADVENT_DONE_DAYS + 1) });
  await db.insert(adventCompletions).values(
    Array.from({ length: ADVENT_DONE_DAYS }, (_, i) => ({
      userId: i % 3 === 2 ? luka.id : ana.id,
      year: ADVENT_DEMO_YEAR,
      day: i + 1,
      completedAt: daysAgo(ADVENT_DONE_DAYS - i, 20),
    }))
  );
  await db.insert(adventMessages).values({ userId: luka.id, year: ADVENT_DEMO_YEAR, day: ADVENT_DONE_DAYS + 1, text: text.adventMessage });
  await db
    .insert(adventRewardCodes)
    .values({ year: ADVENT_DEMO_YEAR, code: DEMO_REWARD_CODE })
    .onConflictDoNothing();
  await db
    .update(adventRewardCodes)
    .set({ userId: null, assignedAt: null })
    .where(and(eq(adventRewardCodes.year, ADVENT_DEMO_YEAR), eq(adventRewardCodes.code, DEMO_REWARD_CODE)));

  return (await storage.getUserById(ana.id))!;
}
