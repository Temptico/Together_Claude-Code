import { eq, and, or, desc, gte, lte, lt, asc, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "./db.js";
import { deleteStoredPhoto } from "./photoStorage.js";
import {
  users,
  loginCodes,
  moods,
  questions,
  questionAnswers,
  challenges,
  challengeCompletions,
  dateIdeas,
  plannedDates,
  pushSubscriptions,
  reactions,
  customQuestions,
  customChallenges,
  dailyAssignments,
  reminderLog,
  wishlistItems,
  loveTaps,
  loveNotes,
  coupleQuizAnswers,
  milestoneEvents,
  feedback,
  tempticoClicks,
  landingVisits,
  gamePrompts,
  gameRounds,
  gameRoundAnswers,
  adventCompletions,
  GAME_SLUGS,
  GAMES,
  type User,
  type GameSlug,
  type GamePrompt,
} from "../shared/schema.js";
import { customAlphabet } from "nanoid";
import { haversineKm, boundingBox } from "./geo.js";
import { isDemoUser } from "./demoUser.js";
import { retentionStats, addActivity } from "./retention.js";
import bcrypt from "bcryptjs";
import { randomInt } from "crypto";

const idGen = customAlphabet("abcdefghijklmnopqrstuvwxyz0123456789", 20);
const codeGen = customAlphabet("ABCDEFGHJKLMNPQRSTUVWXYZ23456789", 8);

export function hashPin(pin: string): Promise<string> {
  return bcrypt.hash(pin, 10);
}

export function verifyPin(pin: string, hash: string): Promise<boolean> {
  return bcrypt.compare(pin, hash);
}

// Strips the PIN hash before a user row is ever sent to a client.
export function omitPin<T extends { pin?: string | null }>(user: T): Omit<T, "pin"> {
  const { pin, ...rest } = user;
  return rest;
}

// YYYY-MM-DD in the server's local time zone (see tz.ts). Not
// toISOString(), which is always UTC — that made "today" roll over at
// 02:00 in Slovenia in summer.
export function localDateKey(d: Date = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

export function todayStr(): string {
  return localDateKey();
}

function dayIndex(dateStr: string): number {
  // Stable integer derived from a YYYY-MM-DD string, used to deterministically
  // pick "today's" question/challenge so both partners see the same one.
  let hash = 0;
  for (let i = 0; i < dateStr.length; i++) {
    hash = (hash * 31 + dateStr.charCodeAt(i)) >>> 0;
  }
  return hash;
}

export function coupleKeyFor(user: User): string {
  return user.partnerId ? [user.id, user.partnerId].sort().join("_") : user.id;
}

// ---------------- Users ----------------
export async function createUser(
  name: string,
  email: string,
  language?: string,
  source?: string,
  marketingConsent?: boolean
): Promise<User> {
  let connectCode = codeGen();
  // extremely unlikely collision, but guard anyway
  while (await getUserByConnectCode(connectCode)) connectCode = codeGen();
  const values: typeof users.$inferInsert = { id: idGen(), name, email, connectCode };
  if (language) values.language = language;
  if (source) values.source = source;
  if (marketingConsent) {
    values.marketingConsent = true;
    values.marketingConsentAt = new Date();
  }
  const [user] = await db.insert(users).values(values).returning();
  return user;
}

// ---------------- Acquisition tracking ----------------
export async function recordLandingVisit(source: string): Promise<void> {
  await db.insert(landingVisits).values({ source });
}

const LOGIN_CODE_TTL_MS = 10 * 60 * 1000;

// One-time login code, emailed to the user in place of a PIN. Any prior
// unused code for this user is invalidated first, so only the most recently
// requested one ever works — requesting a new code silently supersedes an
// older, forgotten one instead of leaving both valid.
export async function createLoginCode(userId: string): Promise<string> {
  const code = String(randomInt(0, 1_000_000)).padStart(6, "0");
  const codeHash = await hashPin(code); // generic bcrypt hash — same helper the old PIN used
  await db.delete(loginCodes).where(and(eq(loginCodes.userId, userId), isNull(loginCodes.usedAt)));
  await db.insert(loginCodes).values({ userId, codeHash, expiresAt: new Date(Date.now() + LOGIN_CODE_TTL_MS) });
  return code;
}

export async function verifyLoginCode(userId: string, code: string): Promise<boolean> {
  const now = new Date();
  const rows = await db
    .select()
    .from(loginCodes)
    .where(and(eq(loginCodes.userId, userId), isNull(loginCodes.usedAt), gte(loginCodes.expiresAt, now)))
    .orderBy(desc(loginCodes.createdAt));
  for (const row of rows) {
    if (await verifyPin(code, row.codeHash)) {
      await db.update(loginCodes).set({ usedAt: now }).where(eq(loginCodes.id, row.id));
      return true;
    }
  }
  return false;
}

export async function getUserByEmail(email: string): Promise<User | undefined> {
  // Case-insensitive, so accounts created before emails were normalized
  // (see emailSchema) are still found.
  const [user] = await db
    .select()
    .from(users)
    .where(sql`lower(${users.email}) = ${email.trim().toLowerCase()}`);
  return user;
}

export async function getUserById(id: string): Promise<User | undefined> {
  const [user] = await db.select().from(users).where(eq(users.id, id));
  return user;
}

export async function getUserByConnectCode(code: string): Promise<User | undefined> {
  const [user] = await db.select().from(users).where(eq(users.connectCode, code));
  return user;
}

export async function updateUser(id: string, patch: Partial<User>): Promise<User> {
  const [user] = await db.update(users).set(patch).where(eq(users.id, id)).returning();
  return user;
}

// Right-to-erasure account deletion: removes every row that references this
// user, unlinks them from their partner, and finally the account itself.
// Content the user created but shared with their partner (planned dates,
// custom questions/challenges) is deleted too rather than reassigned, which
// is the simplest and safest reading of "erase my data." The partner's
// reactions on this user's content go as well, since they point at rows
// that no longer exist.
export async function deleteUserAccount(user: User): Promise<void> {
  // Collected first: once the rows are gone there's no way to find the
  // objects in photo storage.
  const photos = await getUserPhotoUrls(user.id);
  const myMoods = db.select({ id: moods.id }).from(moods).where(eq(moods.userId, user.id));
  const myAnswers = db.select({ id: questionAnswers.id }).from(questionAnswers).where(eq(questionAnswers.userId, user.id));
  const myCompletions = db
    .select({ id: challengeCompletions.id })
    .from(challengeCompletions)
    .where(eq(challengeCompletions.userId, user.id));
  const myGameAnswers = db.select({ id: gameRoundAnswers.id }).from(gameRoundAnswers).where(eq(gameRoundAnswers.userId, user.id));
  const myCustomIdeas = db
    .select({ ideaId: plannedDates.ideaId })
    .from(plannedDates)
    .where(eq(plannedDates.userId, user.id));

  const statements = [
    ...(user.partnerId ? [db.update(users).set({ partnerId: null }).where(eq(users.id, user.partnerId))] : []),
    db.delete(reactions).where(and(eq(reactions.targetType, "mood"), inArray(reactions.targetId, myMoods))),
    db.delete(reactions).where(and(eq(reactions.targetType, "answer"), inArray(reactions.targetId, myAnswers))),
    db.delete(reactions).where(and(eq(reactions.targetType, "challenge"), inArray(reactions.targetId, myCompletions))),
    db.delete(reactions).where(and(eq(reactions.targetType, "game_answer"), inArray(reactions.targetId, myGameAnswers))),
    db.delete(reactions).where(eq(reactions.userId, user.id)),
    // The user's own typed-in date ideas (never in the shared catalog).
    db.delete(dateIdeas).where(and(eq(dateIdeas.custom, true), inArray(dateIdeas.id, myCustomIdeas))),
    db.delete(moods).where(eq(moods.userId, user.id)),
    db.delete(questionAnswers).where(eq(questionAnswers.userId, user.id)),
    db.delete(challengeCompletions).where(eq(challengeCompletions.userId, user.id)),
    db.delete(plannedDates).where(eq(plannedDates.userId, user.id)),
    db.delete(customQuestions).where(eq(customQuestions.createdBy, user.id)),
    db.delete(customChallenges).where(eq(customChallenges.createdBy, user.id)),
    db.delete(wishlistItems).where(eq(wishlistItems.createdBy, user.id)),
    db.delete(loveTaps).where(or(eq(loveTaps.fromUserId, user.id), eq(loveTaps.toUserId, user.id))),
    db.delete(coupleQuizAnswers).where(eq(coupleQuizAnswers.userId, user.id)),
    db.delete(loveNotes).where(or(eq(loveNotes.fromUserId, user.id), eq(loveNotes.toUserId, user.id))),
    db.delete(pushSubscriptions).where(eq(pushSubscriptions.userId, user.id)),
    db.delete(reminderLog).where(eq(reminderLog.userId, user.id)),
    db.delete(gameRoundAnswers).where(eq(gameRoundAnswers.userId, user.id)),
    db.delete(dailyAssignments).where(eq(dailyAssignments.coupleKey, coupleKeyFor(user))),
    db.delete(loginCodes).where(eq(loginCodes.userId, user.id)),
    db.delete(milestoneEvents).where(eq(milestoneEvents.userId, user.id)),
    db.delete(feedback).where(eq(feedback.userId, user.id)),
    db.delete(tempticoClicks).where(eq(tempticoClicks.userId, user.id)),
    db.delete(users).where(eq(users.id, user.id)),
  ];
  await runAtomically(statements);
  for (const photo of photos) deleteStoredPhoto(photo).catch(() => {});
}

// Runs the statements as one unit where the driver supports it (neon-http
// has `batch`, which is a single transaction) and sequentially otherwise
// (PGlite in dev/tests). A half-finished deletion on a Neon hiccup would
// otherwise leave an account with some of its data gone and the login
// still working.
async function runAtomically(statements: any[]): Promise<void> {
  if (statements.length === 0) return;
  if (typeof db.batch === "function") {
    await db.batch(statements);
    return;
  }
  for (const s of statements) await s;
}

// Unlinks a couple without deleting either account. Couple-keyed content
// (daily picks, custom questions/challenges, wishlist, game rounds) is left
// in place — it's unreachable under each user's new solo coupleKey and
// reappears only if these same two people reconnect. Both connect codes are
// regenerated: connecting needs nothing but the other person's code, so an
// ex who still knows the old one could otherwise silently re-link.
export async function disconnectPartner(user: User): Promise<User> {
  if (user.partnerId) {
    await db.update(users).set({ partnerId: null, connectCode: codeGen() }).where(eq(users.id, user.partnerId));
  }
  const [updated] = await db
    .update(users)
    .set({ partnerId: null, connectCode: codeGen() })
    .where(eq(users.id, user.id))
    .returning();
  return updated;
}

export async function connectPartner(
  userId: string,
  code: string
): Promise<{ ok: true; partner: User } | { ok: false; error: string }> {
  const me = await getUserById(userId);
  if (!me) return { ok: false, error: "Uporabnik ne obstaja" };
  if (me.partnerId) return { ok: false, error: "Že imaš povezanega partnerja" };

  const target = await getUserByConnectCode(code.toUpperCase());
  if (!target) return { ok: false, error: "Koda ne obstaja" };
  if (target.id === userId) return { ok: false, error: "Ne moreš se povezati sam s seboj" };
  if (target.partnerId) return { ok: false, error: "Ta uporabnik je že povezan z nekom drugim" };

  await db.update(users).set({ partnerId: target.id }).where(eq(users.id, userId));
  await db.update(users).set({ partnerId: userId }).where(eq(users.id, target.id));

  const partner = await getUserById(target.id);
  return { ok: true, partner: partner! };
}

// ---------------- Moods ----------------
export async function getMoodForDate(userId: string, date: string) {
  const [mood] = await db
    .select()
    .from(moods)
    .where(and(eq(moods.userId, userId), eq(moods.date, date)));
  return mood;
}

export async function createMood(userId: string, level: number, note: string | undefined, date: string) {
  // One per user per day, enforced by moods_user_date_idx — a double tap
  // or a retried request lands on the conflict instead of a second row.
  const [mood] = await db.insert(moods).values({ userId, level, note, date }).onConflictDoNothing().returning();
  return mood ?? (await getMoodForDate(userId, date));
}

export async function getRecentMoods(userId: string, limit = 30) {
  return db.select().from(moods).where(eq(moods.userId, userId)).orderBy(desc(moods.date)).limit(limit);
}

// ---------------- Questions ----------------
export async function getAllQuestions() {
  // Deactivated questions (removed from seed.ts, e.g. a duplicate) stay in
  // the table for old answers but leave the daily rotation.
  return db.select().from(questions).where(eq(questions.active, true));
}

async function getBuiltinQuestionOfTheDay(date: string, coupleKey: string) {
  const all = await getAllQuestions();
  if (all.length === 0) return undefined;
  return all[dayIndex(date + coupleKey) % all.length];
}

// Builtin questions/challenges are authored in Slovenian with optional EN/HR
// translations; custom (user-written) ones only ever exist in one language,
// so this is only applied to builtin rows.
export function pickLocalizedText(row: { text: string; textEn: string | null; textHr: string | null }, language: string): string {
  if (language === "en") return row.textEn || row.text;
  if (language === "hr") return row.textHr || row.text;
  return row.text;
}

// Date ideas are authored in Slovenian with optional EN/HR translations,
// same pattern as questions/challenges but across two fields (title +
// description) instead of one. Externally-sourced entries (OSM/Google) never
// have translations — this just falls back to the raw scraped text for those.
export function pickDateIdea<T extends { title: string; titleEn: string | null; titleHr: string | null; description: string; descriptionEn: string | null; descriptionHr: string | null }>(
  idea: T,
  language?: string
): T {
  if (!language || language === "sl") return idea;
  const title = language === "en" ? idea.titleEn || idea.title : language === "hr" ? idea.titleHr || idea.title : idea.title;
  const description =
    language === "en" ? idea.descriptionEn || idea.description : language === "hr" ? idea.descriptionHr || idea.description : idea.description;
  return { ...idea, title, description };
}

export type ResolvedQuestion = { id: number; text: string; category: string; isCustom: boolean };

export async function resolveDailyQuestion(user: User, date: string): Promise<ResolvedQuestion | undefined> {
  const coupleKey = coupleKeyFor(user);

  const [existingAssignment] = await db
    .select()
    .from(dailyAssignments)
    .where(
      and(eq(dailyAssignments.coupleKey, coupleKey), eq(dailyAssignments.date, date), eq(dailyAssignments.type, "question"))
    );

  if (existingAssignment) {
    if (existingAssignment.source === "custom") {
      const [custom] = await db.select().from(customQuestions).where(eq(customQuestions.id, existingAssignment.itemId));
      if (custom) return { id: custom.id, text: custom.text, category: "lastno", isCustom: true };
    } else {
      const [builtin] = await db.select().from(questions).where(eq(questions.id, existingAssignment.itemId));
      if (builtin)
        return { id: builtin.id, text: pickLocalizedText(builtin, user.language), category: builtin.category, isCustom: false };
    }
  }

  const [pendingCustom] = await db
    .select()
    .from(customQuestions)
    .where(and(eq(customQuestions.coupleKey, coupleKey), eq(customQuestions.used, false)))
    .orderBy(asc(customQuestions.createdAt))
    .limit(1);

  if (pendingCustom) {
    await db.update(customQuestions).set({ used: true, usedDate: date }).where(eq(customQuestions.id, pendingCustom.id));
    await db
      .insert(dailyAssignments)
      .values({ coupleKey, date, type: "question", itemId: pendingCustom.id, source: "custom" })
      .onConflictDoNothing();
    return { id: pendingCustom.id, text: pendingCustom.text, category: "lastno", isCustom: true };
  }

  const builtin = await getBuiltinQuestionOfTheDay(date, coupleKey);
  if (!builtin) return undefined;
  await db
    .insert(dailyAssignments)
    .values({ coupleKey, date, type: "question", itemId: builtin.id, source: "builtin" })
    .onConflictDoNothing();
  return { id: builtin.id, text: pickLocalizedText(builtin, user.language), category: builtin.category, isCustom: false };
}

export async function getAnswerForDate(userId: string, questionId: number, date: string) {
  const [answer] = await db
    .select()
    .from(questionAnswers)
    .where(
      and(
        eq(questionAnswers.userId, userId),
        eq(questionAnswers.questionId, questionId),
        eq(questionAnswers.date, date)
      )
    );
  return answer;
}

export async function createAnswer(
  userId: string,
  questionId: number,
  answer: string,
  date: string,
  source: "builtin" | "custom" = "builtin"
) {
  const [row] = await db
    .insert(questionAnswers)
    .values({ userId, questionId, answer, date, source })
    .onConflictDoNothing()
    .returning();
  return row ?? (await getAnswerForDate(userId, questionId, date));
}

export async function getRecentAnswers(userId: string, limit = 30) {
  return db
    .select()
    .from(questionAnswers)
    .where(eq(questionAnswers.userId, userId))
    .orderBy(desc(questionAnswers.date))
    .limit(limit);
}

// ---------------- Challenges ----------------
export async function getActiveChallenges() {
  return db.select().from(challenges).where(eq(challenges.active, true));
}

async function getBuiltinChallengeOfTheDay(date: string, coupleKey: string) {
  const all = await getActiveChallenges();
  if (all.length === 0) return undefined;
  return all[dayIndex(date + coupleKey) % all.length];
}

export type ResolvedChallenge = {
  id: number;
  text: string;
  category: string;
  difficulty: string;
  isCustom: boolean;
  // The daily_assignments row's own date — NOT always "today". Callers must
  // use this (not todayStr()) when accepting/completing, so the completion
  // is matched back to the right assignment by resolveDailyChallenge/
  // isChallengeAssignmentOpen.
  date: string;
};

async function resolveAssignedChallenge(
  assignment: { date: string; source: string; itemId: number },
  language: string
): Promise<ResolvedChallenge | undefined> {
  if (assignment.source === "custom") {
    const [custom] = await db.select().from(customChallenges).where(eq(customChallenges.id, assignment.itemId));
    if (!custom) return undefined;
    return { id: custom.id, text: custom.text, category: "lastno", difficulty: "easy", isCustom: true, date: assignment.date };
  }
  const [builtin] = await db.select().from(challenges).where(eq(challenges.id, assignment.itemId));
  if (!builtin) return undefined;
  return {
    id: builtin.id,
    text: pickLocalizedText(builtin, language),
    category: builtin.category,
    difficulty: builtin.difficulty,
    isCustom: false,
    date: assignment.date,
  };
}

// True once anyone in the couple has actually finished the challenge this
// assignment points to — checked by (challengeId, assignment date), which is
// what challengeCompletions.date means now that completions can happen on a
// later calendar day than the assignment itself.
async function isChallengeAssignmentOpen(assignment: { date: string; itemId: number }, coupleIds: string[]): Promise<boolean> {
  const rows = await db
    .select()
    .from(challengeCompletions)
    .where(
      and(
        eq(challengeCompletions.challengeId, assignment.itemId),
        eq(challengeCompletions.date, assignment.date),
        isNotNull(challengeCompletions.completedAt)
      )
    );
  return !rows.some((r: typeof challengeCompletions.$inferSelect) => coupleIds.includes(r.userId));
}

export async function resolveDailyChallenge(user: User, date: string): Promise<ResolvedChallenge | undefined> {
  const coupleKey = coupleKeyFor(user);
  const coupleIds = user.partnerId ? [user.id, user.partnerId] : [user.id];

  // An unfinished challenge from an earlier day stays "the" daily challenge
  // — a fresh one only rotates in once someone in the couple actually
  // completes it, so an abandoned challenge doesn't silently get swapped out
  // overnight.
  const [mostRecentPast] = await db
    .select()
    .from(dailyAssignments)
    .where(and(eq(dailyAssignments.coupleKey, coupleKey), eq(dailyAssignments.type, "challenge"), lt(dailyAssignments.date, date)))
    .orderBy(desc(dailyAssignments.date))
    .limit(1);

  if (mostRecentPast && (await isChallengeAssignmentOpen(mostRecentPast, coupleIds))) {
    const resolved = await resolveAssignedChallenge(mostRecentPast, user.language);
    if (resolved) return resolved;
  }

  const [existingAssignment] = await db
    .select()
    .from(dailyAssignments)
    .where(
      and(eq(dailyAssignments.coupleKey, coupleKey), eq(dailyAssignments.date, date), eq(dailyAssignments.type, "challenge"))
    );

  if (existingAssignment) {
    const resolved = await resolveAssignedChallenge(existingAssignment, user.language);
    if (resolved) return resolved;
  }

  const [pendingCustom] = await db
    .select()
    .from(customChallenges)
    .where(and(eq(customChallenges.coupleKey, coupleKey), eq(customChallenges.used, false)))
    .orderBy(asc(customChallenges.createdAt))
    .limit(1);

  if (pendingCustom) {
    await db
      .update(customChallenges)
      .set({ used: true, usedDate: date })
      .where(eq(customChallenges.id, pendingCustom.id));
    await db
      .insert(dailyAssignments)
      .values({ coupleKey, date, type: "challenge", itemId: pendingCustom.id, source: "custom" })
      .onConflictDoNothing();
    return { id: pendingCustom.id, text: pendingCustom.text, category: "lastno", difficulty: "easy", isCustom: true, date };
  }

  const builtin = await getBuiltinChallengeOfTheDay(date, coupleKey);
  if (!builtin) return undefined;
  await db
    .insert(dailyAssignments)
    .values({ coupleKey, date, type: "challenge", itemId: builtin.id, source: "builtin" })
    .onConflictDoNothing();
  return {
    id: builtin.id,
    text: pickLocalizedText(builtin, user.language),
    category: builtin.category,
    difficulty: builtin.difficulty,
    isCustom: false,
    date,
  };
}

export async function getCompletionForDate(userId: string, challengeId: number, date: string) {
  const [row] = await db
    .select()
    .from(challengeCompletions)
    .where(
      and(
        eq(challengeCompletions.userId, userId),
        eq(challengeCompletions.challengeId, challengeId),
        eq(challengeCompletions.date, date)
      )
    );
  return row;
}

export async function acceptChallenge(
  userId: string,
  challengeId: number,
  date: string,
  source: "builtin" | "custom" = "builtin"
) {
  const [row] = await db
    .insert(challengeCompletions)
    .values({ userId, challengeId, date, source })
    .onConflictDoNothing()
    .returning();
  return row ?? (await getCompletionForDate(userId, challengeId, date));
}

// Marks an already-accepted challenge as done. Returns undefined if it was
// never accepted — completing isn't possible without accepting first.
export async function markChallengeCompleted(userId: string, challengeId: number, date: string) {
  const existing = await getCompletionForDate(userId, challengeId, date);
  if (!existing) return undefined;
  if (existing.completedAt) return existing;
  const [row] = await db
    .update(challengeCompletions)
    .set({ completedAt: new Date() })
    .where(eq(challengeCompletions.id, existing.id))
    .returning();
  return row;
}

// Only counts challenges that were actually finished, not just accepted —
// used for streaks, memories, and activity tracking. Ordered by completedAt
// (when it was actually done), not the assignment date — a rolled-over
// challenge finished today can have a much older assignment date.
export async function getRecentCompletions(userId: string, limit = 30) {
  return db
    .select()
    .from(challengeCompletions)
    .where(and(eq(challengeCompletions.userId, userId), isNotNull(challengeCompletions.completedAt)))
    .orderBy(desc(challengeCompletions.completedAt))
    .limit(limit);
}

// ---------------- Date ideas ----------------
export async function getDateIdeas(filters: { category?: string; duration?: string; cost?: string }, language?: string) {
  const all = await db.select().from(dateIdeas);
  const filtered = all.filter((idea: typeof dateIdeas.$inferSelect) => {
    // Externally-sourced entries (OSM/Google, upserted from nearby search)
    // only belong in "Najdi v bližini" results — they lack a real
    // description/duration/cost and would look out of place mixed into the
    // hand-curated catalog.
    if (idea.externalId != null) return false;
    // A couple's own manually-typed date ideas are never shown to anyone
    // else — they're only ever reached by id, through that couple's own
    // planned date.
    if (idea.custom) return false;
    if (filters.category && filters.category !== "vse" && idea.category !== filters.category) return false;
    if (filters.duration && idea.duration !== filters.duration) return false;
    if (filters.cost && idea.cost !== filters.cost) return false;
    return true;
  });
  // Ideas tied to a specific city (currently all Ljubljana) sort after the
  // location-agnostic ones, so someone browsing from anywhere else sees
  // relevant content first instead of a screen full of "Ljubljana" badges —
  // Ljubljana-based users still see them, just after the universal ones.
  const sorted = [...filtered].sort((a: typeof dateIdeas.$inferSelect, b: typeof dateIdeas.$inferSelect) => {
    const aCity = a.city ? 1 : 0;
    const bCity = b.city ? 1 : 0;
    return aCity - bCity;
  });
  return sorted.map((idea) => pickDateIdea(idea, language));
}

export async function getDateIdeaById(id: number, language?: string) {
  const [idea] = await db.select().from(dateIdeas).where(eq(dateIdeas.id, id));
  return idea ? pickDateIdea(idea, language) : idea;
}

export { haversineKm };

export async function upsertExternalIdea(idea: {
  externalId: string;
  title: string;
  description: string;
  category: string;
  cost: string;
  duration: string;
  locationType: string;
  city?: string;
  address?: string;
  phone?: string;
  website?: string;
  lat: number;
  lng: number;
}) {
  const [existing] = await db.select().from(dateIdeas).where(eq(dateIdeas.externalId, idea.externalId));
  if (existing) return existing;
  const [row] = await db.insert(dateIdeas).values(idea).onConflictDoNothing({ target: dateIdeas.externalId }).returning();
  if (row) return row;
  const [fallback] = await db.select().from(dateIdeas).where(eq(dateIdeas.externalId, idea.externalId));
  return fallback;
}

export async function getNearbyIdeas(lat: number, lng: number, types: string[], radiusKm = 5, language?: string) {
  // Prefiltered to the surrounding box in SQL: every nearby search stores the
  // OSM places it finds here, so loading the whole table grows without bound.
  const box = boundingBox(lat, lng, radiusKm);
  const candidates = await db
    .select()
    .from(dateIdeas)
    .where(
      and(
        gte(dateIdeas.lat, box.minLat),
        lte(dateIdeas.lat, box.maxLat),
        gte(dateIdeas.lng, box.minLng),
        lte(dateIdeas.lng, box.maxLng)
      )
    );
  return candidates
    .filter((idea: typeof dateIdeas.$inferSelect) =>
      types.length === 0 ? true : types.includes(idea.locationType || "")
    )
    .map((idea: typeof dateIdeas.$inferSelect) => ({
      ...pickDateIdea(idea, language),
      distanceKm: haversineKm(lat, lng, idea.lat!, idea.lng!),
    }))
    .filter((idea: { distanceKm: number }) => idea.distanceKm <= radiusKm)
    .sort((a: { distanceKm: number }, b: { distanceKm: number }) => a.distanceKm - b.distanceKm);
}

// ---------------- Planned dates ----------------
export async function createPlannedDate(
  userId: string,
  ideaId: number,
  scheduledAt: Date,
  notes: string | undefined
) {
  const [row] = await db
    .insert(plannedDates)
    .values({ userId, ideaId, scheduledAt, notes })
    .returning();
  return row;
}

// A user's own idea, typed in directly rather than picked from the catalog.
// Modeled as a one-off `date_ideas` row flagged `custom` (so it never shows
// up in anyone's browsing/search) that the new planned date then points at
// — this reuses everything else planned dates already do (photos,
// completion, reminders, idea title lookups) with no separate code path.
export async function createCustomDateIdea(title: string, description: string) {
  const [idea] = await db
    .insert(dateIdeas)
    .values({
      title,
      description: description || title,
      category: "doma",
      cost: "eur",
      duration: "1h",
      custom: true,
    })
    .returning();
  return idea;
}

export async function createCustomPlannedDate(
  userId: string,
  title: string,
  description: string,
  scheduledAt: Date,
  notes: string | undefined
) {
  const idea = await createCustomDateIdea(title, description);
  const row = await createPlannedDate(userId, idea.id, scheduledAt, notes);
  return { ...row, idea };
}

function coupleIds(user: User): string[] {
  return user.partnerId ? [user.id, user.partnerId] : [user.id];
}

export async function getPlannedDates(user: User) {
  return db
    .select()
    .from(plannedDates)
    .where(inArray(plannedDates.userId, coupleIds(user)))
    .orderBy(plannedDates.scheduledAt);
}

// Every planned_dates column except the base64 photo (~100 KB each). Most
// callers only need dates and status — the home screen polls upcoming dates
// every minute and the scheduler reads every couple's dates each morning —
// and pulling every photo along for that grows with each photo uploaded.
const plannedDateWithoutPhoto = {
  id: plannedDates.id,
  userId: plannedDates.userId,
  ideaId: plannedDates.ideaId,
  scheduledAt: plannedDates.scheduledAt,
  notes: plannedDates.notes,
  completed: plannedDates.completed,
  createdAt: plannedDates.createdAt,
  photoLength: sql<number>`coalesce(length(${plannedDates.photo}), 0)`.mapWith(Number),
};

export type PlannedDateWithoutPhoto = Omit<typeof plannedDates.$inferSelect, "photo"> & { photoLength: number };

export async function getPlannedDatesWithoutPhotos(user: User): Promise<PlannedDateWithoutPhoto[]> {
  return db
    .select(plannedDateWithoutPhoto)
    .from(plannedDates)
    .where(inArray(plannedDates.userId, coupleIds(user)))
    .orderBy(plannedDates.scheduledAt);
}

// Admin-only diagnostic: summarizes a user's planned dates without returning
// the (potentially large) base64 photo payloads themselves — just whether
// each row has one. Used to investigate "my photos disappeared" reports.
export async function getPlannedDatesDebug(user: User) {
  const rows = await getPlannedDatesWithoutPhotos(user);
  return rows.map((d) => ({
    id: d.id,
    userId: d.userId,
    ideaId: d.ideaId,
    scheduledAt: d.scheduledAt,
    completed: d.completed,
    hasPhoto: d.photoLength > 0,
    photoLength: d.photoLength,
    createdAt: d.createdAt,
  }));
}

export async function getUpcomingPlannedDates(user: User, limit = 3): Promise<PlannedDateWithoutPhoto[]> {
  return db
    .select(plannedDateWithoutPhoto)
    .from(plannedDates)
    .where(
      and(
        inArray(plannedDates.userId, coupleIds(user)),
        eq(plannedDates.completed, false),
        gte(plannedDates.scheduledAt, new Date())
      )
    )
    .orderBy(plannedDates.scheduledAt)
    .limit(limit);
}

export async function updatePlannedDate(
  id: number,
  user: User,
  patch: Partial<{ scheduledAt: Date; notes: string; completed: boolean; photo: string | null }>
) {
  const [row] = await db
    .update(plannedDates)
    .set(patch)
    .where(and(eq(plannedDates.id, id), inArray(plannedDates.userId, coupleIds(user))))
    .returning();
  return row;
}

export async function getPlannedDateById(id: number, user: User) {
  const [row] = await db
    .select()
    .from(plannedDates)
    .where(and(eq(plannedDates.id, id), inArray(plannedDates.userId, coupleIds(user))));
  return row;
}

// Returns the deleted row (so its stored photo can be removed too).
export async function deletePlannedDate(id: number, user: User) {
  const [row] = await db
    .delete(plannedDates)
    .where(and(eq(plannedDates.id, id), inArray(plannedDates.userId, coupleIds(user))))
    .returning();
  return row;
}

// Photo URLs of every date a user owns — collected before an account is
// erased so the objects can be removed from storage afterwards.
export async function getUserPhotoUrls(userId: string): Promise<string[]> {
  const [dates, bucket] = await Promise.all([
    db.select({ photo: plannedDates.photo }).from(plannedDates).where(and(eq(plannedDates.userId, userId), isNotNull(plannedDates.photo))),
    db.select({ photo: wishlistItems.photo }).from(wishlistItems).where(and(eq(wishlistItems.createdBy, userId), isNotNull(wishlistItems.photo))),
  ]);
  return [...dates, ...bucket].map((r: { photo: string | null }) => r.photo!).filter((p: string) => !p.startsWith("data:"));
}

// ---------------- Stats & timeline ----------------
export async function getStats(userId: string) {
  const recentMoods = await getRecentMoods(userId, 30);
  const recentAnswers = await getRecentAnswers(userId, 30);
  const recentCompletions = await getRecentCompletions(userId, 30);
  const avgMood =
    recentMoods.length > 0
      ? Math.round((recentMoods.reduce((sum: number, m: { level: number }) => sum + m.level, 0) / recentMoods.length) * 10) / 10
      : 0;
  return {
    moodCount: recentMoods.length,
    answeredCount: recentAnswers.length,
    completedCount: recentCompletions.length,
    avgMood,
  };
}

export type TimelineEntry = {
  type: "mood" | "answer" | "challenge" | "date";
  date: string;
  userId: string;
  detail: any;
};

function dateKeyFromTimestamp(d: Date): string {
  return localDateKey(d);
}

// A challenge can now be accepted/completed days after it was assigned (see
// resolveDailyChallenge's rollover), so challengeCompletions.date means
// "which daily pick this belongs to," not "when it was actually done" —
// anything that needs the real day (streaks, "active today", on-this-day
// memories) must filter on completedAt instead.
function localDayRange(date: string): { start: Date; nextDayStart: Date } {
  const [y, m, d] = date.split("-").map(Number);
  return { start: new Date(y, m - 1, d), nextDayStart: new Date(y, m - 1, d + 1) };
}

function completedOnDate(date: string) {
  const { start, nextDayStart } = localDayRange(date);
  return and(gte(challengeCompletions.completedAt, start), lt(challengeCompletions.completedAt, nextDayStart));
}

async function getRecentCompletedDates(userId: string, limit: number) {
  const rows = await db
    .select()
    .from(plannedDates)
    .where(and(eq(plannedDates.userId, userId), eq(plannedDates.completed, true)))
    .orderBy(desc(plannedDates.scheduledAt))
    .limit(limit);
  return Promise.all(
    rows.map(async (row: typeof plannedDates.$inferSelect) => ({
      ...row,
      idea: await getDateIdeaById(row.ideaId),
    }))
  );
}

// Moods/answers/challenges — the "Recent" section of Memories.
export async function getActivityTimeline(userIds: string[], limit = 20): Promise<TimelineEntry[]> {
  const entries: TimelineEntry[] = [];
  for (const userId of userIds) {
    const [m, a, c] = await Promise.all([
      getRecentMoods(userId, limit),
      getRecentAnswers(userId, limit),
      getRecentCompletions(userId, limit),
    ]);
    for (const mood of m) entries.push({ type: "mood", date: mood.date, userId, detail: mood });
    for (const answer of a) entries.push({ type: "answer", date: answer.date, userId, detail: answer });
    for (const comp of c)
      entries.push({
        type: "challenge",
        date: comp.completedAt ? dateKeyFromTimestamp(new Date(comp.completedAt)) : comp.date,
        userId,
        detail: comp,
      });
  }
  entries.sort((a, b) => (a.date < b.date ? 1 : -1));
  return entries.slice(0, limit);
}

// Completed planned dates — the "Past dates" section of Memories, kept
// separate so busy mood/challenge activity can't crowd dates out of a
// shared limit.
export async function getPastDatesTimeline(userIds: string[], limit = 20): Promise<TimelineEntry[]> {
  const entries: TimelineEntry[] = [];
  for (const userId of userIds) {
    const d = await getRecentCompletedDates(userId, limit);
    for (const planned of d)
      entries.push({ type: "date", date: dateKeyFromTimestamp(new Date(planned.scheduledAt)), userId, detail: planned });
  }
  entries.sort((a, b) => (a.date < b.date ? 1 : -1));
  return entries.slice(0, limit);
}

export async function getOnThisDayMemories(userIds: string[]): Promise<TimelineEntry[]> {
  const now = new Date();
  const targetDate = `${now.getFullYear() - 1}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  const targetDay = localDayRange(targetDate);

  const entries: TimelineEntry[] = [];
  for (const userId of userIds) {
    const [m, a, c, plannedRows] = await Promise.all([
      db.select().from(moods).where(and(eq(moods.userId, userId), eq(moods.date, targetDate))),
      db.select().from(questionAnswers).where(and(eq(questionAnswers.userId, userId), eq(questionAnswers.date, targetDate))),
      db
        .select()
        .from(challengeCompletions)
        .where(and(eq(challengeCompletions.userId, userId), completedOnDate(targetDate))),
      // Filtered to that one day in SQL — it used to load every completed
      // date (photos and all) and pick the matching day out in JS.
      db
        .select()
        .from(plannedDates)
        .where(
          and(
            eq(plannedDates.userId, userId),
            eq(plannedDates.completed, true),
            gte(plannedDates.scheduledAt, targetDay.start),
            lt(plannedDates.scheduledAt, targetDay.nextDayStart)
          )
        ),
    ]);
    for (const mood of m) entries.push({ type: "mood", date: mood.date, userId, detail: mood });
    for (const answer of a) entries.push({ type: "answer", date: answer.date, userId, detail: answer });
    for (const comp of c) entries.push({ type: "challenge", date: targetDate, userId, detail: comp });
    for (const planned of plannedRows as (typeof plannedDates.$inferSelect)[]) {
      entries.push({ type: "date", date: targetDate, userId, detail: { ...planned, idea: await getDateIdeaById(planned.ideaId) } });
    }
  }
  return entries;
}

export async function calculateStreak(userId: string): Promise<number> {
  // Enough rows to count past the 365-day milestone; with 60 the streak
  // silently stopped at 60 and the 100/365 milestones could never fire.
  const [m, a, c] = await Promise.all([
    getRecentMoods(userId, 400),
    getRecentAnswers(userId, 400),
    getRecentCompletions(userId, 400),
  ]);
  const activeDays = new Set<string>([
    ...m.map((x: { date: string }) => x.date),
    ...a.map((x: { date: string }) => x.date),
    // completedAt (when it actually happened), not the assignment date — a
    // rolled-over challenge finished today must count toward today's streak
    // even if it was originally assigned days ago.
    ...c.map((x: { date: string; completedAt: Date | null }) => (x.completedAt ? dateKeyFromTimestamp(new Date(x.completedAt)) : x.date)),
  ]);
  let streak = 0;
  const cursor = new Date();
  // if today has no activity yet, streak counts from yesterday backwards
  if (!activeDays.has(localDateKey(cursor))) {
    cursor.setDate(cursor.getDate() - 1);
  }
  while (activeDays.has(localDateKey(cursor))) {
    streak++;
    cursor.setDate(cursor.getDate() - 1);
  }
  return streak;
}

// ---------------- Milestones ----------------
const MILESTONE_STREAK_THRESHOLDS = [7, 30, 60, 100, 365];

// Called right after any activity that can move the streak (mood, answer,
// challenge completion) — checks whether that action just pushed the streak
// to exactly one of the thresholds, and if this user has never hit that
// particular one before, records it. Returns the newly-crossed milestone so
// the caller can fire a push notification, or undefined if nothing new
// happened (the vastly more common case — most activity doesn't land on a
// round number).
export async function checkStreakMilestone(userId: string): Promise<{ id: number; type: string; value: number } | undefined> {
  const streak = await calculateStreak(userId);
  if (!MILESTONE_STREAK_THRESHOLDS.includes(streak)) return undefined;
  const type = `streak_${streak}`;
  const [inserted] = await db
    .insert(milestoneEvents)
    .values({ userId, type, value: streak })
    .onConflictDoNothing({ target: [milestoneEvents.userId, milestoneEvents.type] })
    .returning();
  return inserted;
}

export async function getPendingMilestone(userId: string) {
  const [row] = await db
    .select()
    .from(milestoneEvents)
    .where(and(eq(milestoneEvents.userId, userId), isNull(milestoneEvents.dismissedAt)))
    .orderBy(desc(milestoneEvents.createdAt))
    .limit(1);
  return row;
}

export async function dismissMilestone(id: number, userId: string) {
  await db
    .update(milestoneEvents)
    .set({ dismissedAt: new Date() })
    .where(and(eq(milestoneEvents.id, id), eq(milestoneEvents.userId, userId)));
}

// ---------------- Temptico click tracking ----------------
export async function recordTempticoClick(userId: string, source: string) {
  await db.insert(tempticoClicks).values({ userId, source });
}

// ---------------- Push subscriptions ----------------
export async function savePushSubscription(
  userId: string,
  endpoint: string,
  p256dh: string,
  auth: string
) {
  // A browser endpoint belongs to whoever is logged in on that device now:
  // after a logout and a different login on a shared phone, the row is
  // re-bound instead of the first account's notifications carrying on.
  const [existing] = await db
    .select()
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.endpoint, endpoint));
  if (existing) {
    if (existing.userId === userId && existing.p256dh === p256dh && existing.auth === auth) return existing;
    const [updated] = await db
      .update(pushSubscriptions)
      .set({ userId, p256dh, auth })
      .where(eq(pushSubscriptions.id, existing.id))
      .returning();
    return updated;
  }
  const [row] = await db
    .insert(pushSubscriptions)
    .values({ userId, endpoint, p256dh, auth })
    .returning();
  return row;
}

export async function getPushSubscriptionsForUser(userId: string) {
  return db.select().from(pushSubscriptions).where(eq(pushSubscriptions.userId, userId));
}

// For endpoints the push service reports as gone (404/410): keeps the table
// from filling with dead rows that every reminder retries.
export async function deletePushSubscriptionByEndpoint(endpoint: string) {
  await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, endpoint));
}

// ---------------- Custom questions & challenges ----------------
export async function createCustomQuestion(user: User, text: string) {
  const [row] = await db
    .insert(customQuestions)
    .values({ coupleKey: coupleKeyFor(user), createdBy: user.id, text })
    .returning();
  return row;
}

export async function getCustomQuestions(user: User) {
  return db
    .select()
    .from(customQuestions)
    .where(eq(customQuestions.coupleKey, coupleKeyFor(user)))
    .orderBy(desc(customQuestions.createdAt));
}

export async function deleteCustomQuestion(id: number, user: User) {
  await db.delete(customQuestions).where(and(eq(customQuestions.id, id), eq(customQuestions.coupleKey, coupleKeyFor(user))));
}

export async function createCustomChallenge(user: User, text: string) {
  const [row] = await db
    .insert(customChallenges)
    .values({ coupleKey: coupleKeyFor(user), createdBy: user.id, text })
    .returning();
  return row;
}

export async function getCustomChallenges(user: User) {
  return db
    .select()
    .from(customChallenges)
    .where(eq(customChallenges.coupleKey, coupleKeyFor(user)))
    .orderBy(desc(customChallenges.createdAt));
}

export async function deleteCustomChallenge(id: number, user: User) {
  await db
    .delete(customChallenges)
    .where(and(eq(customChallenges.id, id), eq(customChallenges.coupleKey, coupleKeyFor(user))));
}

// ---------------- Wishlist ----------------
export async function getWishlist(user: User) {
  return db
    .select()
    .from(wishlistItems)
    .where(eq(wishlistItems.coupleKey, coupleKeyFor(user)))
    .orderBy(desc(wishlistItems.createdAt));
}

export async function createWishlistItem(user: User, text: string) {
  const [row] = await db
    .insert(wishlistItems)
    .values({ coupleKey: coupleKeyFor(user), createdBy: user.id, text })
    .returning();
  return row;
}

export async function getWishlistItem(id: number, user: User) {
  const [row] = await db
    .select()
    .from(wishlistItems)
    .where(and(eq(wishlistItems.id, id), eq(wishlistItems.coupleKey, coupleKeyFor(user))));
  return row;
}

// Ticking an item off records who did it and when; unticking clears both
// (and the photo stays, in case it was a mis-tap).
export async function updateWishlistItem(
  id: number,
  user: User,
  patch: { completed?: boolean; photo?: string | null }
) {
  const set: Record<string, unknown> = {};
  if (patch.completed !== undefined) {
    set.completed = patch.completed;
    set.completedAt = patch.completed ? new Date() : null;
    set.completedBy = patch.completed ? user.id : null;
  }
  if (patch.photo !== undefined) set.photo = patch.photo;
  if (Object.keys(set).length === 0) return getWishlistItem(id, user);
  const [row] = await db
    .update(wishlistItems)
    .set(set)
    .where(and(eq(wishlistItems.id, id), eq(wishlistItems.coupleKey, coupleKeyFor(user))))
    .returning();
  return row;
}

export async function deleteWishlistItem(id: number, user: User) {
  const [row] = await db
    .delete(wishlistItems)
    .where(and(eq(wishlistItems.id, id), eq(wishlistItems.coupleKey, coupleKeyFor(user))))
    .returning();
  return row;
}

// Ticked-off bucket list items, newest first — a section of Memories.
export async function getCompletedWishlist(user: User, limit: number) {
  return db
    .select()
    .from(wishlistItems)
    .where(and(eq(wishlistItems.coupleKey, coupleKeyFor(user)), eq(wishlistItems.completed, true)))
    .orderBy(desc(wishlistItems.completedAt), desc(wishlistItems.createdAt))
    .limit(limit);
}

// ---------------- "Thinking of you" ----------------
function startOfToday(): Date {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  return d;
}

// Records a tap and says whether to push it: a burst of taps sends one
// notification, not ten.
export const LOVE_TAP_PUSH_GAP_MS = 60_000;
export async function sendLoveTap(user: User): Promise<{ push: boolean }> {
  const [last] = await db
    .select({ createdAt: loveTaps.createdAt })
    .from(loveTaps)
    .where(and(eq(loveTaps.fromUserId, user.id), eq(loveTaps.toUserId, user.partnerId!)))
    .orderBy(desc(loveTaps.createdAt))
    .limit(1);
  await db.insert(loveTaps).values({ fromUserId: user.id, toUserId: user.partnerId! });
  return { push: !last || Date.now() - last.createdAt.getTime() >= LOVE_TAP_PUSH_GAP_MS };
}

export async function getLoveTapSummary(user: User) {
  if (!user.partnerId) return null;
  const since = startOfToday();
  const [sent, received, [last]] = await Promise.all([
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(loveTaps)
      .where(and(eq(loveTaps.fromUserId, user.id), eq(loveTaps.toUserId, user.partnerId), gte(loveTaps.createdAt, since))),
    db
      .select({ n: sql<number>`count(*)::int` })
      .from(loveTaps)
      .where(and(eq(loveTaps.fromUserId, user.partnerId), eq(loveTaps.toUserId, user.id), gte(loveTaps.createdAt, since))),
    db
      .select({ id: loveTaps.id, createdAt: loveTaps.createdAt })
      .from(loveTaps)
      .where(and(eq(loveTaps.fromUserId, user.partnerId), eq(loveTaps.toUserId, user.id)))
      .orderBy(desc(loveTaps.createdAt))
      .limit(1),
  ]);
  return { sentToday: Number(sent[0]?.n ?? 0), receivedToday: Number(received[0]?.n ?? 0), lastReceived: last ?? null };
}

// ---------------- Love jar ----------------
type NoteRow = typeof loveNotes.$inferSelect;

// Every jar starts with one note from the app itself, so it's never empty
// on the first look. One per person ever (a unique index on to_user_id for
// these), added the first time their jar is opened while in a couple.
export const WELCOME_NOTE_FROM = "together";
const WELCOME_NOTE_TEXT: Record<string, string> = {
  sl: "Cenim te, ker si ti. ❤️",
  en: "I appreciate you for being you. ❤️",
  hr: "Cijenim te jer si ti. ❤️",
};

async function ensureWelcomeNote(user: User) {
  await db
    .insert(loveNotes)
    .values({ fromUserId: WELCOME_NOTE_FROM, toUserId: user.id, text: WELCOME_NOTE_TEXT[user.language] ?? WELCOME_NOTE_TEXT.sl })
    .onConflictDoNothing();
}

// Notes the partner wrote to this user (and the other way round) while
// they're a couple; an ex's notes never show up.
export async function getLoveJar(user: User) {
  if (!user.partnerId) return null;
  await ensureWelcomeNote(user);
  const since = startOfToday();
  const [toMe, fromMe] = await Promise.all([
    db
      .select()
      .from(loveNotes)
      .where(and(inArray(loveNotes.fromUserId, [user.partnerId, WELCOME_NOTE_FROM]), eq(loveNotes.toUserId, user.id)))
      .orderBy(desc(loveNotes.drawnAt)),
    db
      .select()
      .from(loveNotes)
      .where(and(eq(loveNotes.fromUserId, user.id), eq(loveNotes.toUserId, user.partnerId)))
      .orderBy(desc(loveNotes.createdAt)),
  ]);
  const drawn = (toMe as NoteRow[]).filter((n) => n.drawnAt);
  const today = drawn.find((n) => n.drawnAt! >= since) ?? null;
  return {
    waiting: (toMe as NoteRow[]).filter((n) => !n.drawnAt).length,
    today: today
      ? { id: today.id, text: today.text, createdAt: today.createdAt, fromApp: today.fromUserId === WELCOME_NOTE_FROM }
      : null,
    drawn: drawn
      .slice(0, 50)
      .map((n) => ({ id: n.id, text: n.text, drawnAt: n.drawnAt, fromApp: n.fromUserId === WELCOME_NOTE_FROM })),
    mine: (fromMe as NoteRow[]).slice(0, 50).map((n) => ({ id: n.id, text: n.text, drawnAt: n.drawnAt })),
    mineWaiting: (fromMe as NoteRow[]).filter((n) => !n.drawnAt).length,
  };
}

// Says whether to tell the partner: a few notes written in one go send
// one push, not one each.
export const LOVE_NOTE_PUSH_GAP_MS = 10 * 60_000;
export async function addLoveNote(user: User, text: string): Promise<{ push: boolean }> {
  const [last] = await db
    .select({ createdAt: loveNotes.createdAt })
    .from(loveNotes)
    .where(and(eq(loveNotes.fromUserId, user.id), eq(loveNotes.toUserId, user.partnerId!)))
    .orderBy(desc(loveNotes.createdAt))
    .limit(1);
  await db.insert(loveNotes).values({ fromUserId: user.id, toUserId: user.partnerId!, text: text.trim() });
  return { push: !last || Date.now() - last.createdAt.getTime() >= LOVE_NOTE_PUSH_GAP_MS };
}

// One note a day, picked at random from the ones still in the jar.
// "drawn-welcome" is the app's own note (no partner to tell about it).
export async function drawLoveNote(user: User): Promise<"drawn" | "drawn-welcome" | "already" | "empty"> {
  const jar = await getLoveJar(user);
  if (!jar) return "empty";
  if (jar.today) return "already";
  const [pick] = await db
    .select({ id: loveNotes.id, fromUserId: loveNotes.fromUserId })
    .from(loveNotes)
    .where(
      and(
        inArray(loveNotes.fromUserId, [user.partnerId!, WELCOME_NOTE_FROM]),
        eq(loveNotes.toUserId, user.id),
        isNull(loveNotes.drawnAt)
      )
    )
    .orderBy(sql`random()`)
    .limit(1);
  if (!pick) return "empty";
  await db.update(loveNotes).set({ drawnAt: new Date() }).where(eq(loveNotes.id, pick.id));
  return pick.fromUserId === WELCOME_NOTE_FROM ? "drawn-welcome" : "drawn";
}

// Only your own notes that are still in the jar can be taken back.
export async function deleteLoveNote(user: User, id: number): Promise<boolean> {
  const rows = await db
    .delete(loveNotes)
    .where(and(eq(loveNotes.id, id), eq(loveNotes.fromUserId, user.id), isNull(loveNotes.drawnAt)))
    .returning();
  return rows.length > 0;
}

// ---------------- Couple quiz ----------------
export async function getQuizAnswers(userId: string): Promise<number[] | null> {
  const [row] = await db.select().from(coupleQuizAnswers).where(eq(coupleQuizAnswers.userId, userId));
  if (!row) return null;
  try {
    return JSON.parse(row.answers);
  } catch {
    return null;
  }
}

// Returns whether this is the user's first time (a retake doesn't re-notify).
export async function saveQuizAnswers(userId: string, answers: number[]): Promise<{ first: boolean }> {
  const existing = await getQuizAnswers(userId);
  const value = JSON.stringify(answers);
  if (existing) {
    await db.update(coupleQuizAnswers).set({ answers: value, updatedAt: new Date() }).where(eq(coupleQuizAnswers.userId, userId));
    return { first: false };
  }
  await db.insert(coupleQuizAnswers).values({ userId, answers: value }).onConflictDoNothing();
  return { first: true };
}

// ---------------- Reactions ----------------
export async function toggleReaction(
  userId: string,
  targetType: "mood" | "answer" | "challenge" | "game_answer",
  targetId: number,
  emoji: string
) {
  const [existing] = await db
    .select()
    .from(reactions)
    .where(and(eq(reactions.targetType, targetType), eq(reactions.targetId, targetId), eq(reactions.userId, userId)));

  if (existing && existing.emoji === emoji) {
    await db.delete(reactions).where(eq(reactions.id, existing.id));
    return null;
  }
  if (existing) {
    const [row] = await db.update(reactions).set({ emoji }).where(eq(reactions.id, existing.id)).returning();
    return row;
  }
  const [row] = await db.insert(reactions).values({ userId, targetType, targetId, emoji }).returning();
  return row;
}

export async function getTargetOwner(
  targetType: "mood" | "answer" | "challenge" | "game_answer",
  targetId: number
): Promise<string | undefined> {
  if (targetType === "mood") {
    const [row] = await db.select().from(moods).where(eq(moods.id, targetId));
    return row?.userId;
  }
  if (targetType === "answer") {
    const [row] = await db.select().from(questionAnswers).where(eq(questionAnswers.id, targetId));
    return row?.userId;
  }
  if (targetType === "game_answer") {
    const [row] = await db.select().from(gameRoundAnswers).where(eq(gameRoundAnswers.id, targetId));
    return row?.userId;
  }
  const [row] = await db.select().from(challengeCompletions).where(eq(challengeCompletions.id, targetId));
  return row?.userId;
}

export async function getReactionsForTargets(targetType: "mood" | "answer" | "challenge" | "game_answer", targetIds: number[]) {
  if (targetIds.length === 0) return new Map<number, { userId: string; emoji: string }[]>();
  const all = await db.select().from(reactions).where(eq(reactions.targetType, targetType));
  const map = new Map<number, { userId: string; emoji: string }[]>();
  for (const r of all) {
    if (!targetIds.includes(r.targetId)) continue;
    const list = map.get(r.targetId) || [];
    list.push({ userId: r.userId, emoji: r.emoji });
    map.set(r.targetId, list);
  }
  return map;
}

// ---------------- Games ----------------
// A "round" is one shared deck of prompts a couple plays through for a given
// game — the whole authored library at once (currently 15 per game), not an
// open-ended daily drip like questions/challenges — reused while still open
// so both partners answer the exact same deck.

function pickLocalizedOption(
  row: { optionA: string | null; optionAEn: string | null; optionAHr: string | null; optionB: string | null; optionBEn: string | null; optionBHr: string | null },
  language: string
): { optionA: string; optionB: string } | null {
  if (!row.optionA || !row.optionB) return null;
  if (language === "en") return { optionA: row.optionAEn || row.optionA, optionB: row.optionBEn || row.optionB };
  if (language === "hr") return { optionA: row.optionAHr || row.optionA, optionB: row.optionBHr || row.optionB };
  return { optionA: row.optionA, optionB: row.optionB };
}

// Shapes a prompt row for the client: localized text (+ options for
// "choice"-format games), with no raw translation columns leaking through.
export function localizeGamePrompt(prompt: GamePrompt, language?: string) {
  const lang = language || "sl";
  const options = pickLocalizedOption(prompt, lang);
  return {
    id: prompt.id,
    gameSlug: prompt.gameSlug,
    text: pickLocalizedText(prompt, lang),
    optionA: options?.optionA,
    optionB: options?.optionB,
  };
}

export async function getGamePrompts(gameSlug: GameSlug): Promise<GamePrompt[]> {
  // Only active prompts are dealt into new rounds; a round already holding
  // a since-retired prompt still loads it by id elsewhere.
  return db
    .select()
    .from(gamePrompts)
    .where(and(eq(gamePrompts.gameSlug, gameSlug), eq(gamePrompts.active, true)));
}

function shuffle<T>(arr: T[]): T[] {
  const copy = [...arr];
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

async function roundIsComplete(round: typeof gameRounds.$inferSelect, coupleIds: string[]): Promise<boolean> {
  if (coupleIds.length < 2) return false; // no partner yet — a round can never "complete" solo
  const promptIds: number[] = JSON.parse(round.promptIds);
  const answers = await db.select().from(gameRoundAnswers).where(eq(gameRoundAnswers.roundId, round.id));
  return promptIds.every((pid) =>
    coupleIds.every((uid) => answers.some((a: typeof gameRoundAnswers.$inferSelect) => a.promptId === pid && a.userId === uid))
  );
}

// Returns the couple's current deck for this game. An unfinished deck is
// always resumed. A finished one is returned as-is too (so the "you've both
// finished — see your results" notification opens the results, not a fresh
// deck) unless startNew is set — the recap's "Play again" button. A new
// deck holds at most GAME_ROUND_SIZE prompts: ones from this couple's past
// rounds of the game are left out, and only used to top the deck up once
// fewer fresh ones remain — so a bigger library means more fresh rounds,
// not longer ones.
const GAME_ROUND_SIZE = 15;

export async function getOrCreateGameRound(user: User, gameSlug: GameSlug, startNew = false) {
  const coupleKey = coupleKeyFor(user);
  const coupleIds = user.partnerId ? [user.id, user.partnerId] : [user.id];

  const existingRounds = await db
    .select()
    .from(gameRounds)
    .where(and(eq(gameRounds.coupleKey, coupleKey), eq(gameRounds.gameSlug, gameSlug)))
    .orderBy(desc(gameRounds.createdAt));

  if (existingRounds.length > 0) {
    const latest = existingRounds[0];
    if (!startNew || !(await roundIsComplete(latest, coupleIds))) return { round: latest, isNew: false };
  }

  const allPrompts = await getGamePrompts(gameSlug);
  if (allPrompts.length === 0) return undefined;
  const usedIds = new Set(existingRounds.flatMap((r: typeof gameRounds.$inferSelect) => JSON.parse(r.promptIds) as number[]));
  const fresh = shuffle(allPrompts.filter((p) => !usedIds.has(p.id))).slice(0, GAME_ROUND_SIZE);
  const topUp = shuffle(allPrompts.filter((p) => usedIds.has(p.id))).slice(0, GAME_ROUND_SIZE - fresh.length);
  const promptIds = [...fresh, ...topUp].map((p) => p.id);

  const [round] = await db
    .insert(gameRounds)
    .values({ coupleKey, gameSlug, promptIds: JSON.stringify(promptIds), createdBy: user.id })
    .returning();
  return { round, isNew: true };
}

export async function getGameRoundById(id: number) {
  const [round] = await db.select().from(gameRounds).where(eq(gameRounds.id, id));
  return round;
}

// A specific round, only if it belongs to this user's current couple — used
// to reopen a past round's results from Memories.
export async function getGameRoundForUser(user: User, roundId: number) {
  const round = await getGameRoundById(roundId);
  return round && round.coupleKey === coupleKeyFor(user) ? round : undefined;
}

export type CompletedGameRound = {
  roundId: number;
  gameSlug: string;
  completedAt: Date;
  total: number;
  // How many prompts both partners answered the same way — only meaningful
  // for boolean/choice games; null for free-text ones.
  matches: number | null;
};

// Finished rounds (both partners answered every prompt), newest first — the
// "Games played" section of Memories.
export async function getCompletedGameRounds(user: User, limit = 10): Promise<CompletedGameRound[]> {
  if (!user.partnerId) return [];
  const coupleIds = [user.id, user.partnerId];
  const rounds = await db
    .select()
    .from(gameRounds)
    .where(eq(gameRounds.coupleKey, coupleKeyFor(user)))
    .orderBy(desc(gameRounds.createdAt))
    .limit(limit * 2);
  if (rounds.length === 0) return [];

  const answers = await db
    .select()
    .from(gameRoundAnswers)
    .where(inArray(gameRoundAnswers.roundId, rounds.map((r: typeof gameRounds.$inferSelect) => r.id)));

  const result: CompletedGameRound[] = [];
  for (const round of rounds as (typeof gameRounds.$inferSelect)[]) {
    const promptIds: number[] = JSON.parse(round.promptIds);
    const roundAnswers = answers.filter((a: typeof gameRoundAnswers.$inferSelect) => a.roundId === round.id);
    const answerOf = (promptId: number, userId: string) =>
      roundAnswers.find((a: typeof gameRoundAnswers.$inferSelect) => a.promptId === promptId && a.userId === userId);
    const complete = promptIds.every((pid) => coupleIds.every((uid) => answerOf(pid, uid)));
    if (!complete) continue;

    const format = GAMES[round.gameSlug as GameSlug]?.format;
    const matches =
      format === "text"
        ? null
        : promptIds.filter((pid) => answerOf(pid, coupleIds[0])!.answer === answerOf(pid, coupleIds[1])!.answer).length;
    const completedAt = new Date(
      Math.max(...roundAnswers.map((a: typeof gameRoundAnswers.$inferSelect) => new Date(a.createdAt).getTime()))
    );
    result.push({ roundId: round.id, gameSlug: round.gameSlug, completedAt, total: promptIds.length, matches });
    if (result.length >= limit) break;
  }
  return result;
}

export async function getGameRoundAnswers(roundId: number) {
  return db.select().from(gameRoundAnswers).where(eq(gameRoundAnswers.roundId, roundId));
}

export async function submitGameRoundAnswer(roundId: number, userId: string, promptId: number, answer: string) {
  const [row] = await db
    .insert(gameRoundAnswers)
    .values({ roundId, promptId, userId, answer })
    .onConflictDoUpdate({
      target: [gameRoundAnswers.roundId, gameRoundAnswers.promptId, gameRoundAnswers.userId],
      set: { answer },
    })
    .returning();
  return row;
}

// Small per-game progress summary for the Home screen's game cards —
// how many of the current deck's prompts this user (and their partner)
// have answered so far, without shipping the full deck/answers.
export async function getGamesSummary(user: User) {
  const coupleKey = coupleKeyFor(user);
  const summary: Record<string, { total: number; mine: number; partnerDone: number }> = {};
  for (const slug of GAME_SLUGS) {
    const rounds = await db
      .select()
      .from(gameRounds)
      .where(and(eq(gameRounds.coupleKey, coupleKey), eq(gameRounds.gameSlug, slug)))
      .orderBy(desc(gameRounds.createdAt))
      .limit(1);
    if (rounds.length === 0) {
      summary[slug] = { total: 0, mine: 0, partnerDone: 0 };
      continue;
    }
    const round = rounds[0];
    const promptIds: number[] = JSON.parse(round.promptIds);
    const answers = await getGameRoundAnswers(round.id);
    summary[slug] = {
      total: promptIds.length,
      mine: answers.filter((a: typeof gameRoundAnswers.$inferSelect) => a.userId === user.id).length,
      partnerDone: user.partnerId
        ? answers.filter((a: typeof gameRoundAnswers.$inferSelect) => a.userId === user.partnerId).length
        : 0,
    };
  }
  return summary;
}

// ---------------- Random idea ----------------
export async function getRandomDateIdea(excludeId?: number, language?: string) {
  const all = await db.select().from(dateIdeas);
  // "Surprise me" must work for every user regardless of where they live, so
  // it only draws from curated ideas with no city tied to them (not sourced
  // from OSM either) — most of the curated catalog is Ljubljana-specific,
  // which made this feature useless for anyone testing from elsewhere.
  // Custom ideas are one couple's private text — never another couple's surprise.
  const curated = all.filter((i: typeof dateIdeas.$inferSelect) => i.externalId == null && i.city == null && !i.custom);
  const pool = excludeId ? curated.filter((i: typeof dateIdeas.$inferSelect) => i.id !== excludeId) : curated;
  if (pool.length === 0) return undefined;
  return pickDateIdea(pool[Math.floor(Math.random() * pool.length)], language);
}

// ---------------- Scheduler helpers ----------------
export async function getAllUsers(): Promise<User[]> {
  return db.select().from(users);
}

export async function hasActivityToday(userId: string, date: string): Promise<boolean> {
  const [mood] = await db.select().from(moods).where(and(eq(moods.userId, userId), eq(moods.date, date)));
  if (mood) return true;
  const [answer] = await db
    .select()
    .from(questionAnswers)
    .where(and(eq(questionAnswers.userId, userId), eq(questionAnswers.date, date)));
  if (answer) return true;
  const [completion] = await db
    .select()
    .from(challengeCompletions)
    .where(
      and(
        eq(challengeCompletions.userId, userId),
        completedOnDate(date)
      )
    );
  return !!completion;
}

export function deriveReminderTime(user: User, date: string): string {
  if (user.reminderTime !== "random") return user.reminderTime;
  // Deterministic pseudo-random hour (9-21) derived from user id + date, stable for the whole day.
  const hour = 9 + (dayIndex(user.id + date) % 13);
  return `${String(hour).padStart(2, "0")}:00`;
}

export async function wasReminderSent(userId: string, date: string, type: string): Promise<boolean> {
  const [row] = await db
    .select()
    .from(reminderLog)
    .where(and(eq(reminderLog.userId, userId), eq(reminderLog.date, date), eq(reminderLog.type, type)));
  return !!row;
}

export async function markReminderSent(userId: string, date: string, type: string) {
  await db.insert(reminderLog).values({ userId, date, type }).onConflictDoNothing();
}

// Atomic "mark, then send only if we were the one who marked": two server
// instances (e.g. during a zero-downtime deploy) both ticking at the same
// time can't both pass a separate wasReminderSent check. True exactly once.
export async function claimReminder(userId: string, date: string, type: string): Promise<boolean> {
  const rows = await db.insert(reminderLog).values({ userId, date, type }).onConflictDoNothing().returning();
  return rows.length > 0;
}

// ---------------- Feedback ----------------
export async function createFeedback(userId: string, category: string, text: string) {
  const [row] = await db.insert(feedback).values({ userId, category, text }).returning();
  return row;
}

// Admin-only read: joins in the author's name/email so the dashboard doesn't
// need a second round trip per row.
export async function getAllFeedbackWithUsers() {
  const rows = await db
    .select({
      id: feedback.id,
      category: feedback.category,
      text: feedback.text,
      createdAt: feedback.createdAt,
      userName: users.name,
      userEmail: users.email,
    })
    .from(feedback)
    .leftJoin(users, eq(feedback.userId, users.id))
    .orderBy(desc(feedback.createdAt));
  return rows;
}

// ---------------- Admin ----------------
export async function getAdminStats() {
  const allUsers = (await db.select().from(users)).filter((u: User) => !isDemoUser(u));
  const today = todayStr();
  const weekAgoDate = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  const weekAgoStr = localDateKey(weekAgoDate);

  const totalUsers = allUsers.length;
  const connectedUsers = allUsers.filter((u: User) => u.partnerId).length;
  const connectedCouples = Math.round(connectedUsers / 2);
  const newThisWeek = allUsers.filter((u: User) => u.createdAt >= weekAgoDate).length;

  const [
    todayMoods,
    todayAnswers,
    todayCompletions,
    weekMoods,
    weekAnswers,
    weekCompletions,
    allMoods,
    allAnswers,
    allCompletions,
    allPlanned,
    allWishlist,
    subs,
  ] = await Promise.all([
    db.select().from(moods).where(eq(moods.date, today)),
    db.select().from(questionAnswers).where(eq(questionAnswers.date, today)),
    db.select().from(challengeCompletions).where(completedOnDate(today)),
    db.select().from(moods).where(gte(moods.date, weekAgoStr)),
    db.select().from(questionAnswers).where(gte(questionAnswers.date, weekAgoStr)),
    db.select().from(challengeCompletions).where(gte(challengeCompletions.completedAt, weekAgoDate)),
    db.select().from(moods),
    db.select().from(questionAnswers),
    db.select().from(challengeCompletions).where(isNotNull(challengeCompletions.completedAt)),
    db.select({ completed: plannedDates.completed, photoLength: plannedDateWithoutPhoto.photoLength }).from(plannedDates),
    db.select().from(wishlistItems),
    db.select().from(pushSubscriptions),
  ]);

  const [allMilestones, allTempticoClicks, allLandingVisits, allGameRounds, streaks, gameAnswerDays, adventDays, tapDays] = await Promise.all([
    db.select().from(milestoneEvents),
    db.select().from(tempticoClicks),
    db.select().from(landingVisits),
    db.select().from(gameRounds),
    Promise.all(allUsers.map((u: User) => calculateStreak(u.id))),
    db.select({ userId: gameRoundAnswers.userId, at: gameRoundAnswers.createdAt }).from(gameRoundAnswers),
    db.select({ userId: adventCompletions.userId, at: adventCompletions.completedAt }).from(adventCompletions),
    db.select({ userId: loveTaps.fromUserId, at: loveTaps.createdAt }).from(loveTaps),
  ]);

  // Every day each user did anything in the app — feeds "active today/this
  // week" and the retention section.
  const activity = new Map<string, Set<string>>();
  for (const m of allMoods as { userId: string; date: string }[]) addActivity(activity, m.userId, m.date);
  for (const a of allAnswers as { userId: string; date: string }[]) addActivity(activity, a.userId, a.date);
  for (const c of allCompletions as { userId: string; completedAt: Date }[]) addActivity(activity, c.userId, c.completedAt);
  for (const r of [...gameAnswerDays, ...adventDays, ...tapDays] as { userId: string; at: Date }[]) addActivity(activity, r.userId, r.at);
  const retention = retentionStats(allUsers, activity);

  const gameRoundsBySlug: Record<string, number> = {};
  for (const r of allGameRounds as { gameSlug: string }[]) gameRoundsBySlug[r.gameSlug] = (gameRoundsBySlug[r.gameSlug] || 0) + 1;

  const streakDistribution = { zero: 0, d1to6: 0, d7to29: 0, d30to59: 0, d60to99: 0, d100plus: 0 };
  for (const s of streaks) {
    if (s === 0) streakDistribution.zero++;
    else if (s < 7) streakDistribution.d1to6++;
    else if (s < 30) streakDistribution.d7to29++;
    else if (s < 60) streakDistribution.d30to59++;
    else if (s < 100) streakDistribution.d60to99++;
    else streakDistribution.d100plus++;
  }

  const milestonesByType: Record<string, number> = {};
  for (const m of allMilestones as { type: string }[]) milestonesByType[m.type] = (milestonesByType[m.type] || 0) + 1;

  const tempticoClicksBySource: Record<string, number> = {};
  for (const c of allTempticoClicks as { source: string }[])
    tempticoClicksBySource[c.source] = (tempticoClicksBySource[c.source] || 0) + 1;

  // Acquisition: landing visits (anyone who arrived via a tagged QR/link,
  // whether or not they ever registered) vs. actual signups per source —
  // pairing the two is what turns "N scans" into a real conversion number.
  const visitsBySource: Record<string, number> = {};
  for (const v of allLandingVisits as { source: string }[]) visitsBySource[v.source] = (visitsBySource[v.source] || 0) + 1;
  const signupsBySource: Record<string, number> = {};
  for (const u of allUsers as User[]) if (u.source) signupsBySource[u.source] = (signupsBySource[u.source] || 0) + 1;

  const activeTodaySet = new Set<string>();
  const activeThisWeekSet = new Set<string>();
  const realUserIds = new Set(allUsers.map((u: User) => u.id));
  for (const [userId, days] of activity) {
    if (!realUserIds.has(userId)) continue;
    if (days.has(today)) activeTodaySet.add(userId);
    if ([...days].some((d) => d >= weekAgoStr)) activeThisWeekSet.add(userId);
  }

  const usersWithPushSub = new Set(subs.map((s: { userId: string }) => s.userId)).size;
  const pwaInstalledCount = allUsers.filter((u: User) => u.pwaInstalledAt).length;

  const languageCounts: Record<string, number> = {};
  for (const u of allUsers as User[]) languageCounts[u.language] = (languageCounts[u.language] || 0) + 1;

  const recentUsers = [...allUsers]
    .sort((a: User, b: User) => b.createdAt.getTime() - a.createdAt.getTime())
    .slice(0, 500) // effectively "all users" for this app's scale — admin table doubles as the account-management list
    .map((u: User) => ({ name: u.name, email: u.email, connected: !!u.partnerId, createdAt: u.createdAt, source: u.source }));

  return {
    totalUsers,
    connectedCouples,
    newThisWeek,
    activeToday: activeTodaySet.size,
    activeThisWeek: activeThisWeekSet.size,
    usersWithPushSub,
    retention,
    pwaInstalledCount,
    languageCounts,
    streakDistribution,
    milestonesTotal: allMilestones.length,
    milestonesByType,
    tempticoClicksTotal: allTempticoClicks.length,
    tempticoClicksBySource,
    gamesPlayedTotal: allGameRounds.length,
    gameRoundsBySlug,
    visitsBySource,
    signupsBySource,
    totals: {
      moods: allMoods.length,
      answers: allAnswers.length,
      completions: allCompletions.length,
      plannedDates: allPlanned.length,
      completedDates: allPlanned.filter((d: { completed: boolean }) => d.completed).length,
      datesWithPhotos: allPlanned.filter((d: { photoLength: number }) => d.photoLength > 0).length,
      wishlistItems: allWishlist.length,
    },
    recentUsers,
  };
}
