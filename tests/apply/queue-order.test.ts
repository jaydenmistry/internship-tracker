import { describe, expect, it } from "vitest";
import { compareQueued, nextWaiting, warningsFor, type PastApplication } from "@/lib/apply/queue-order";

const NOW = new Date("2026-12-28T12:00:00Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * 86_400_000);

describe("queue order", () => {
  it("goes by deadline, then score, then who was queued first", () => {
    const role = (id: string, deadline: string | null, finalScore: number | null, queuedAt: string) => ({
      id,
      deadline: deadline ? new Date(deadline) : null,
      finalScore,
      queuedAt: new Date(queuedAt),
    });
    const roles = [
      role("unscored", null, null, "2026-12-01"),
      role("later", null, 80, "2026-12-03"),
      role("earlier", null, 80, "2026-12-02"),
      role("best", null, 95, "2026-12-04"),
      role("jan", "2027-01-20", 40, "2026-12-05"),
      role("dec", "2026-12-30", 30, "2026-12-06"),
    ];
    expect(roles.toSorted(compareQueued).map((r) => r.id)).toEqual(["dec", "jan", "best", "earlier", "later", "unscored"]);
  });

  it("moves to the next role still waiting, starting over at the top", () => {
    expect(nextWaiting([true, false, true], 0)).toBe(2);
    expect(nextWaiting([true, false, true], 2)).toBe(0);
    expect(nextWaiting([false, true, false], 1)).toBe(1);
    expect(nextWaiting([false, false], 0)).toBe(-1);
    expect(nextWaiting([], 0)).toBe(-1);
  });
});

describe("queue warnings", () => {
  const role = { company: "acme", title: "backend intern", requisitionId: "R1", likelyClosed: false };
  const applied = (over: Partial<PastApplication> = {}): PastApplication => ({
    company: "acme",
    title: "something else",
    requisitionId: null,
    appliedAt: daysAgo(3),
    ...over,
  });

  it("says nothing about a first application, or one role there already", () => {
    expect(warningsFor(role, [], NOW)).toEqual([]);
    expect(warningsFor(role, [applied(), applied({ company: "other" })], NOW)).toEqual([]);
  });

  it("warns about the same requisition at that company only", () => {
    expect(warningsFor(role, [applied({ requisitionId: "R1", appliedAt: null })], NOW)[0]).toMatch(/already applied to this one/);
    expect(warningsFor(role, [applied({ requisitionId: "R1", company: "other" })], NOW)).toEqual([]);
    // Two roles that both lack a requisition id are not the same one.
    expect(warningsFor({ ...role, requisitionId: null }, [applied()], NOW)).toEqual([]);
  });

  it("warns about the same title there when the requisition can't settle it", () => {
    const same = applied({ title: "backend intern", appliedAt: null });
    expect(warningsFor(role, [same], NOW)).toEqual(["You already applied to a role with this title here."]);
    expect(warningsFor(role, [{ ...same, company: "other" }], NOW)).toEqual([]);
    // One warning about it is enough.
    expect(warningsFor(role, [{ ...same, requisitionId: "R1" }], NOW)).toHaveLength(1);
    expect(warningsFor({ ...role, title: "" }, [{ ...same, title: "" }], NOW)).toEqual([]);
  });

  it("counts roles there over the last 30 days", () => {
    const past = [applied(), applied({ appliedAt: daysAgo(29) }), applied({ appliedAt: daysAgo(31) }), applied({ appliedAt: null })];
    expect(warningsFor(role, past, NOW)).toEqual(["You applied to 2 roles here in the last 30 days."]);
  });

  it("warns that a posting has probably closed, and never matches on a missing company", () => {
    expect(warningsFor({ ...role, likelyClosed: true }, [], NOW)[0]).toMatch(/probably closed/);
    expect(warningsFor({ ...role, company: "" }, [applied({ company: "" }), applied({ company: "" })], NOW)).toEqual([]);
  });
});
