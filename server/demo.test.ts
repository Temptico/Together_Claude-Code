import { afterEach, beforeAll, describe, expect, it } from "vitest";
import * as storage from "./storage.js";
import * as advent from "./advent.js";
import { demoTokenMatches, resetDemoCouple, DEMO_REWARD_CODE } from "./demo.js";
import { isDemoUser } from "./demoUser.js";
import { setupDatabase } from "./testUtils.js";

beforeAll(setupDatabase);
afterEach(() => {
  delete process.env.DEMO_TOKEN;
});

describe("demo couple", () => {
  it("only opens with the configured token", () => {
    expect(demoTokenMatches("anything")).toBe(false);
    process.env.DEMO_TOKEN = "short";
    expect(demoTokenMatches("short")).toBe(false);
    process.env.DEMO_TOKEN = "a-long-secret-token";
    expect(demoTokenMatches("a-long-secret-token")).toBe(true);
    expect(demoTokenMatches("a-long-secret-tokeX")).toBe(false);
    expect(demoTokenMatches(undefined)).toBe(false);
  });

  it("builds a connected pair with content, and rebuilds it from scratch", async () => {
    const ana = await resetDemoCouple("hr");
    expect(isDemoUser(ana)).toBe(true);
    expect(ana.language).toBe("hr");
    const luka = (await storage.getUserById(ana.partnerId!))!;
    expect(luka.partnerId).toBe(ana.id);

    expect(await storage.getLoveJar(ana)).toMatchObject({ waiting: 5, mineWaiting: 2, today: null });
    expect((await storage.getLoveJar(ana))!.drawn).toHaveLength(2);
    expect(await storage.getQuizAnswers(luka.id)).not.toBeNull();
    expect(await storage.getWishlist(ana)).toHaveLength(6);

    const season = advent.adventSeasonFor(ana);
    expect(season).toEqual({ year: advent.ADVENT_DEMO_YEAR, phase: "active", today: 24 });
    const state: any = await advent.getAdventState(ana, "hr");
    expect(state.joined).toBe(true);

    // Opening the next door reaches the goal: the demo code, and no real one.
    await advent.completeAdventDay(ana, 10);
    expect(await advent.ensureAdventReward(ana)).toBeNull();
    const after: any = await advent.getAdventState(ana, "hr");
    expect(JSON.stringify(after)).toContain(DEMO_REWARD_CODE);

    // A second open starts over: new accounts, the code back in the pool.
    const again = await resetDemoCouple("sl");
    expect(again.id).not.toBe(ana.id);
    expect(await storage.getUserById(ana.id)).toBeUndefined();
    expect(await storage.getUserById(luka.id)).toBeUndefined();
    expect(await storage.getLoveJar(again)).toMatchObject({ waiting: 5 });
    expect(JSON.stringify(await advent.getAdventState(again, "sl"))).not.toContain(DEMO_REWARD_CODE);
  });
});

describe("tester preview day", () => {
  afterEach(() => {
    delete process.env.ADVENT_TESTER_TODAY;
  });

  it("opens doors up to ADVENT_TESTER_TODAY for testers, all 24 without it", async () => {
    const tester = { ...(await storage.createUser("Petra", "petra@test.local", "hr")), adventTester: true };
    expect(advent.adventSeasonFor(tester).today).toBe(24);
    process.env.ADVENT_TESTER_TODAY = "5";
    expect(advent.adventSeasonFor(tester)).toMatchObject({ year: advent.ADVENT_TEST_YEAR, phase: "active", today: 5 });
    expect(advent.isAdventDayOpen(tester, 5, 5)).toBe(true);
    expect(advent.isAdventDayOpen(tester, 6, 5)).toBe(false);
    process.env.ADVENT_TESTER_TODAY = "99";
    expect(advent.adventSeasonFor(tester).today).toBe(24);
  });
});
