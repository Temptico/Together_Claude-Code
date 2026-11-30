import { beforeAll, describe, expect, it } from "vitest";
import * as storage from "./storage.js";
import * as advent from "./advent.js";
import { broadcastTargets, pickBroadcastText } from "./broadcast.js";
import { resetDemoCouple } from "./demo.js";
import { createTestCouple, createTestUser, setupDatabase } from "./testUtils.js";

beforeAll(setupDatabase);

describe("admin broadcast", () => {
  it("gives each language its own text, Slovenian when one is left empty", () => {
    const texts = { sl: { title: "Advent", body: "Živjo" }, hr: { title: "", body: "Bok" }, en: { body: "  " } };
    expect(pickBroadcastText(texts, "sl")).toEqual({ title: "Advent", body: "Živjo" });
    expect(pickBroadcastText(texts, "hr")).toEqual({ title: "Together", body: "Bok" });
    expect(pickBroadcastText(texts, "en")).toEqual({ title: "Advent", body: "Živjo" });
  });

  it("only counts people with a subscribed device, never the demo pair, and can skip advent couples", async () => {
    const before = (await broadcastTargets("all")).length;
    const noDevice = await createTestUser("NoDevice");
    const { a, b } = await createTestCouple();
    await storage.savePushSubscription(a.id, `https://push.test/${a.id}`, "k", "x");
    await storage.savePushSubscription(b.id, `https://push.test/${b.id}`, "k", "x");
    const demo = await resetDemoCouple("sl");
    await storage.savePushSubscription(demo.id, `https://push.test/${demo.id}`, "k", "x");

    const all = (await broadcastTargets("all")).map((u) => u.id);
    expect(all).toHaveLength(before + 2);
    expect(all).not.toContain(noDevice.id);
    expect(all).not.toContain(demo.id);

    // Once either partner joins the calendar, the couple is left out.
    await advent.joinAdvent(a);
    const notJoined = (await broadcastTargets("advent-not-joined")).map((u) => u.id);
    expect(notJoined).not.toContain(a.id);
    expect(notJoined).not.toContain(b.id);
  });
});
