// Admin "send a notification" tool: the admin writes the text in each app
// language and every recipient gets their own (Slovenian when a language
// is left empty). Only people who can actually receive a push count:
// notifications on and at least one subscribed device. The demo couple is
// never included.

import { getAllUsers, getPushSubscriptionsForUser } from "./storage.js";
import { notifyUser } from "./push.js";
import { adventSeason, isCoupleJoined } from "./advent.js";
import { isDemoUser } from "./demoUser.js";
import type { User } from "../shared/schema.js";

export type BroadcastAudience = "all" | "advent-not-joined";
export type BroadcastText = { title?: string; body?: string };
export type BroadcastTexts = Partial<Record<"sl" | "en" | "hr", BroadcastText>>;

export async function broadcastTargets(audience: BroadcastAudience): Promise<User[]> {
  const users = (await getAllUsers()).filter((u: User) => u.notificationsEnabled && !isDemoUser(u));
  const { year } = adventSeason();
  const checks = await Promise.all(
    users.map(async (u: User) => {
      if ((await getPushSubscriptionsForUser(u.id)).length === 0) return false;
      if (audience === "advent-not-joined" && (await isCoupleJoined(u, year))) return false;
      return true;
    })
  );
  return users.filter((_: User, i: number) => checks[i]);
}

// The text for one language: its own if written, else Slovenian.
export function pickBroadcastText(texts: BroadcastTexts, lang: string): { title: string; body: string } {
  const own = texts[lang as "sl" | "en" | "hr"];
  const chosen = own?.body?.trim() ? own : texts.sl;
  return { title: chosen?.title?.trim() || "Together", body: chosen?.body?.trim() || "" };
}

export async function sendBroadcast(texts: BroadcastTexts, audience: BroadcastAudience): Promise<{ recipients: number }> {
  const targets = await broadcastTargets(audience);
  await Promise.all(
    targets.map((u) =>
      notifyUser(u.id, (lang) => ({ ...pickBroadcastText(texts, lang), tag: "admin-broadcast" })).catch(() => {})
    )
  );
  return { recipients: targets.length };
}
