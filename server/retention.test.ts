import { describe, expect, it } from "vitest";
import { retentionStats } from "./retention.js";

const now = new Date(2026, 11, 16, 12); // Wed 16 Dec 2026
const at = (m: number, d: number) => new Date(2026, m - 1, d, 10);

describe("retentionStats", () => {
  it("counts pairing, never-active users and who came back after a week", () => {
    const users = [
      { id: "a", createdAt: at(12, 1), partnerId: "b" }, // paired, back on day 9
      { id: "b", createdAt: at(12, 1), partnerId: "a" }, // paired, only signup day
      { id: "c", createdAt: at(12, 2), partnerId: null }, // alone, never active
      { id: "d", createdAt: at(12, 14), partnerId: null }, // too new for the 7-day check
    ];
    const activity = new Map([
      ["a", new Set(["2026-12-01", "2026-12-10"])],
      ["b", new Set(["2026-12-01"])],
      ["d", new Set(["2026-12-14", "2026-12-15"])],
    ]);
    const s = retentionStats(users, activity, now);

    expect(s).toMatchObject({ total: 4, paired: 2, neverActive: 1 });
    expect(s.returnedAfter7).toEqual({ paired: 1, pairedOf: 2, unpaired: 0, unpairedOf: 1 });

    // Newest week first; weeks without signups are left out.
    expect(s.cohorts.map((c) => c.weekStart)).toEqual(["2026-12-14", "2026-11-30"]);
    expect(s.cohorts[0]).toMatchObject({ signups: 1, cameBack: 1, returnedAfter7: null });
    expect(s.cohorts[1]).toMatchObject({ signups: 3, paired: 2, neverActive: 1, cameBack: 1, returnedAfter7: 1, eligibleAfter7: 3 });
  });
});
