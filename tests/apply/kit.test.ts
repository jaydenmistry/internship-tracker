import { describe, expect, it } from "vitest";
import { DEFAULT_KIT, kitFor, KitSchema, parseKit, prefillKit, type KitEntry } from "@/lib/apply/kit";

const entry = (over: Partial<KitEntry>): KitEntry => ({ id: "x", group: "work", label: "Field", value: "v", track: null, ...over });

describe("application kit", () => {
  it("starts with empty fields, each with its own id, that can be saved as they are", () => {
    expect(DEFAULT_KIT.every((e) => e.value === "")).toBe(true);
    expect(new Set(DEFAULT_KIT.map((e) => e.id)).size).toBe(DEFAULT_KIT.length);
    expect(KitSchema.safeParse(DEFAULT_KIT).success).toBe(true);
  });

  it("drops a broken stored field instead of losing the rest", () => {
    const good = entry({ id: "a" });
    expect(parseKit([good, { id: "b" }, "nonsense", { ...good, id: "c", track: "PART_TIME" }])).toEqual([good]);
    expect(parseKit(null)).toEqual(DEFAULT_KIT);
    expect(parseKit([])).toEqual([]);
  });

  it("shows a role only the filled-in fields for its side, in order", () => {
    const kit = [
      entry({ id: "both" }),
      entry({ id: "intern", track: "INTERNSHIP" }),
      entry({ id: "blank", value: "  " }),
      entry({ id: "full", track: "FULL_TIME" }),
    ];
    expect(kitFor(kit, "INTERNSHIP").map((e) => e.id)).toEqual(["both", "intern"]);
    expect(kitFor(kit, "FULL_TIME").map((e) => e.id)).toEqual(["both", "full"]);
  });

  it("fills in what the letterhead already says, and overwrites nothing", () => {
    const letterhead = {
      name: "Sam Q Rivera",
      contactLines: ["Athens, GA | (555) 010-0199 | sam@example.com", "sam.example.com | linkedin.com/in/samq | https://github.com/samq"],
    };
    const typed = DEFAULT_KIT.map((e) => (e.id === "phone" ? { ...e, value: "mine" } : e));
    const filled = Object.fromEntries(prefillKit(typed, letterhead).map((e) => [e.id, e.value]));
    expect(filled).toMatchObject({
      "first-name": "Sam",
      "last-name": "Q Rivera",
      email: "sam@example.com",
      phone: "mine",
      linkedin: "linkedin.com/in/samq",
      github: "https://github.com/samq",
      gpa: "",
    });
    expect(prefillKit(DEFAULT_KIT, letterhead).find((e) => e.id === "phone")?.value).toBe("(555) 010-0199");
    expect(prefillKit(DEFAULT_KIT, { name: "", contactLines: [] })).toEqual(DEFAULT_KIT);
  });
});
