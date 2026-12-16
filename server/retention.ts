import { localDateKey } from "./storage.js";

// Admin-dashboard retention numbers. "Active" on a day = did anything in the
// app that day (mood, answer, challenge, game answer, advent door, love tap);
// `activity` maps userId → the set of YYYY-MM-DD keys they were active on.

type RetentionUser = { id: string; createdAt: Date; partnerId: string | null };

export type RetentionCohort = {
  weekStart: string; // Monday, YYYY-MM-DD
  signups: number;
  paired: number;
  neverActive: number;
  // active again on any day after the signup day
  cameBack: number;
  // active on day 7 or later; null while nobody in the cohort is 7 days old
  returnedAfter7: number | null;
  eligibleAfter7: number;
};

export type RetentionStats = {
  total: number;
  paired: number;
  neverActive: number;
  returnedAfter7: { paired: number; pairedOf: number; unpaired: number; unpairedOf: number };
  cohorts: RetentionCohort[];
};

const DAY_MS = 24 * 60 * 60 * 1000;

function addDaysKey(d: Date, days: number): string {
  return localDateKey(new Date(d.getTime() + days * DAY_MS));
}

function mondayKey(d: Date): string {
  const day = (d.getDay() + 6) % 7; // Monday = 0
  return addDaysKey(d, -day);
}

export function retentionStats(
  users: RetentionUser[],
  activity: Map<string, Set<string>>,
  now: Date = new Date(),
  weeks = 8
): RetentionStats {
  const todayKey = localDateKey(now);
  const result: RetentionStats = {
    total: users.length,
    paired: 0,
    neverActive: 0,
    returnedAfter7: { paired: 0, pairedOf: 0, unpaired: 0, unpairedOf: 0 },
    cohorts: [],
  };
  const cohorts = new Map<string, RetentionCohort>();
  const firstWeek = mondayKey(new Date(now.getTime() - (weeks - 1) * 7 * DAY_MS));

  for (const u of users) {
    const days = activity.get(u.id) ?? new Set<string>();
    const signupKey = localDateKey(u.createdAt);
    const day7Key = addDaysKey(u.createdAt, 7);
    const eligible = day7Key <= todayKey;
    const never = days.size === 0;
    const cameBack = [...days].some((d) => d > signupKey);
    const returned = [...days].some((d) => d >= day7Key);

    if (u.partnerId) result.paired++;
    if (never) result.neverActive++;
    if (eligible) {
      if (u.partnerId) {
        result.returnedAfter7.pairedOf++;
        if (returned) result.returnedAfter7.paired++;
      } else {
        result.returnedAfter7.unpairedOf++;
        if (returned) result.returnedAfter7.unpaired++;
      }
    }

    const week = mondayKey(u.createdAt);
    if (week < firstWeek) continue;
    let c = cohorts.get(week);
    if (!c) {
      c = { weekStart: week, signups: 0, paired: 0, neverActive: 0, cameBack: 0, returnedAfter7: 0, eligibleAfter7: 0 };
      cohorts.set(week, c);
    }
    c.signups++;
    if (u.partnerId) c.paired++;
    if (never) c.neverActive++;
    if (cameBack) c.cameBack++;
    if (eligible) {
      c.eligibleAfter7++;
      if (returned) c.returnedAfter7 = (c.returnedAfter7 ?? 0) + 1;
    }
  }

  result.cohorts = [...cohorts.values()]
    .map((c) => (c.eligibleAfter7 === 0 ? { ...c, returnedAfter7: null } : c))
    .sort((a, b) => b.weekStart.localeCompare(a.weekStart));
  return result;
}

export function addActivity(activity: Map<string, Set<string>>, userId: string, day: string | Date) {
  const key = typeof day === "string" ? day : localDateKey(day);
  let set = activity.get(userId);
  if (!set) activity.set(userId, (set = new Set()));
  set.add(key);
}
