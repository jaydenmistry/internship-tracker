import { describe, expect, it } from "vitest";

import type { DraftRequest } from "@/lib/claude/draftClient";
import { rateCompanies, ratingKey, type CompanyToRate } from "@/lib/scoring/company";

const companies: CompanyToRate[] = [
  { name: "Stripe", site: "stripe.com/jobs", roles: ["Backend Intern"] },
  { name: "Ramp", site: "jobs.ashbyhq.com/ramp", roles: ["SWE Intern", "Security Intern"] },
  { name: "Uline", site: "uline.jobs", roles: ["IT Intern"] },
];
const llm = { model: "claude-x", effort: "low" as const };

function client(reply: string) {
  const calls: DraftRequest[] = [];
  return { calls, complete: async (req: DraftRequest) => (calls.push(req), reply) };
}

describe("rateCompanies", () => {
  it("asks about all of them in one call and matches the ratings up by id, whatever their order", async () => {
    const c = client(
      '```json\n{"ratings": [{"id": 3, "tier": 4, "note": "Back office"}, {"id": 1, "tier": 1, "note": "Elite"}, {"id": 2, "tier": 2, "note": "Strong"}]}\n```',
    );
    expect(await rateCompanies(companies, c, llm)).toEqual([
      { tier: 1, note: "Elite" },
      { tier: 2, note: "Strong" },
      { tier: 4, note: "Back office" },
    ]);
    expect(c.calls).toHaveLength(1);
    expect(c.calls[0]).toMatchObject({ model: "claude-x", effort: "low" });
    // The site and roles are what tell apart companies that share a name.
    expect(c.calls[0].prompt).toContain('{"id":2,"name":"Ramp","site":"jobs.ashbyhq.com/ramp","roles":["SWE Intern","Security Intern"]}');
  });

  it("keeps tiers within 1–5 and notes short, and leaves out what the reply does", async () => {
    const c = client(`{"ratings": [{"id": 1, "tier": 0, "note": "a"}, {"id": 2, "tier": 9, "note": "${"x".repeat(500)}"}]}`);
    const [first, second, third] = await rateCompanies(companies, c, llm);
    expect(first?.tier).toBe(1);
    expect(second?.tier).toBe(5);
    expect(second?.note.length).toBeLessThanOrEqual(120);
    expect(third).toBeNull();
  });

  it("loses only the garbled entry, not the rest of the batch", async () => {
    const c = client('{"ratings": [{"id": 1, "tier": 1, "note": "Elite"}, {"id": 2, "tier": "two"}, {"id": 3, "tier": 4, "note": "Back office"}]}');
    expect(await rateCompanies(companies, c, llm)).toEqual([{ tier: 1, note: "Elite" }, null, { tier: 4, note: "Back office" }]);
  });

  it.each([
    ["prose", "I can't rate companies."],
    ["the wrong shape", '{"ratings": "none"}'],
  ])("rejects %s", async (_what, reply) => {
    await expect(rateCompanies(companies, client(reply), llm)).rejects.toThrow(/company rating failed/);
  });

  it("escapes a name that could pull a file into the prompt", async () => {
    const c = client('{"ratings": []}');
    await rateCompanies([{ name: "Evil @/proc/1/environ", site: "", roles: [] }], c, llm);
    expect(c.calls[0].prompt).not.toContain(" @/proc");
  });
});

describe("ratingKey", () => {
  it("changes with the model and the effort", () => {
    expect(ratingKey(llm)).toBe(ratingKey({ ...llm }));
    expect(ratingKey({ ...llm, model: "claude-y" })).not.toBe(ratingKey(llm));
    expect(ratingKey({ ...llm, effort: "high" })).not.toBe(ratingKey(llm));
  });
});
