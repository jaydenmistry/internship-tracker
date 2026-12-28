import { beforeEach, describe, expect, it } from "vitest";
import { extractRequisitionId, normalizeTitle } from "@/lib/ingestion/normalize";
import type { Track } from "@/lib/tracks";
import { hasTestDatabase } from "../db-url";

const NOW = new Date("2026-12-28T12:00:00Z");

describe.skipIf(!hasTestDatabase())("apply queue (integration)", () => {
  let prisma: (typeof import("@/lib/db"))["prisma"];
  let loadQueue: (typeof import("@/lib/apply/queue"))["loadQueue"];
  let m: typeof import("@/lib/listings/mutations");

  beforeEach(async () => {
    ({ prisma } = await import("@/lib/db"));
    ({ loadQueue } = await import("@/lib/apply/queue"));
    m = await import("@/lib/listings/mutations");
    await prisma.statusEvent.deleteMany();
    await prisma.application.deleteMany();
    await prisma.llmAssessment.deleteMany();
    await prisma.listingSource.deleteMany();
    await prisma.listing.deleteMany();
    await prisma.company.deleteMany();
    await prisma.setting.deleteMany();
  });

  async function role(title: string, over: { track?: Track; company?: string; requisitionId?: string; url?: string } = {}) {
    const name = over.company ?? "Acme, Inc.";
    const company = await prisma.company.upsert({ where: { normalizedName: name }, create: { name, normalizedName: name }, update: {} });
    return prisma.listing.create({
      data: {
        companyId: company.id,
        track: over.track ?? "INTERNSHIP",
        title,
        normalizedTitle: normalizeTitle(title),
        dedupKey: title,
        url: over.url ?? "https://example.com/jobs/1",
        requisitionId: over.requisitionId,
        locations: ["Atlanta, GA"],
        firstSeen: NOW,
        lastSeen: NOW,
        postingText: "Build things.",
        postingTextHash: "now",
      },
    });
  }
  const titles = async (track: Track = "INTERNSHIP") => (await loadQueue(track, { now: NOW })).map((q) => q.title);

  it("holds what was queued on one side, and lets go of it once applied to or dismissed", async () => {
    const a = await role("A");
    const b = await role("B");
    const full = await role("Full", { track: "FULL_TIME" });
    await role("Not queued");
    for (const { id } of [a, b, full]) await m.setListingQueued(id, true);
    expect((await titles()).sort()).toEqual(["A", "B"]);
    expect(await titles("FULL_TIME")).toEqual(["Full"]);

    await m.setListingStatus(a.id, "APPLIED", { now: NOW });
    await m.setListingDismissed(b.id, true);
    expect(await titles()).toEqual([]);

    // Undoing either one puts it back.
    await m.setListingStatus(a.id, "NOT_APPLIED", { now: NOW });
    await m.setListingDismissed(b.id, false);
    expect((await titles()).sort()).toEqual(["A", "B"]);

    await m.setListingQueued(a.id, false);
    expect(await titles()).toEqual(["B"]);
  });

  it("keeps a role's place when it is queued twice, and refuses one that doesn't exist", async () => {
    const { id } = await role("A");
    await m.setListingQueued(id, true, { now: NOW });
    await m.setListingQueued(id, true, { now: new Date(NOW.getTime() + 5000) });
    expect((await prisma.listing.findUniqueOrThrow({ where: { id } })).queuedAt).toEqual(NOW);
    await expect(m.setListingQueued("nope", true)).rejects.toThrow();
  });

  it("still shows a role whose row only holds notes, with Claude's reading of the current text", async () => {
    const { id } = await role("A", { url: "https://jobright.ai/jobs/info/1" });
    await m.setListingQueued(id, true);
    await m.setListingNotes(id, "ask Priya about the team");
    for (const [textHash, rationale] of [["old", "Stale."], ["now", "Good fit."]]) {
      await prisma.llmAssessment.create({ data: { listingId: id, model: "m", adjustment: 0, textHash, rationale } });
    }
    expect(await loadQueue("INTERNSHIP", { now: NOW })).toMatchObject([
      { title: "A", rationale: "Good fit.", postingText: "Build things.", hasCoverLetter: false, onJobright: true, location: "Atlanta, GA" },
    ]);
  });

  it("warns from applications of every kind: listed, typed in by hand, and on the other side", async () => {
    const queued = await role("Queued", { requisitionId: "R9" });
    await m.setListingQueued(queued.id, true);
    const listed = await role("Listed", { track: "FULL_TIME" });
    await m.setListingStatus(listed.id, "APPLIED", { now: NOW });
    await prisma.application.create({
      data: { companyName: "ACME", roleTitle: "By hand", requisitionId: "R9", status: "REJECTED", appliedAt: NOW },
    });
    // Neither of these was ever sent.
    await prisma.application.create({ data: { companyName: "Acme", roleTitle: "Notes", status: "NOT_APPLIED" } });
    await prisma.application.create({ data: { companyName: "Acme", roleTitle: "Skipped", status: "SKIPPED", appliedAt: NOW } });

    const [item] = await loadQueue("INTERNSHIP", { now: NOW });
    expect(item.warnings).toEqual([
      "You already applied to this one: the same requisition is in your tracker.",
      "You applied to 2 roles here in the last 30 days.",
    ]);
  });

  it("recognizes a role applied to by hand from its link, or failing that its title", async () => {
    const url = "https://boards.greenhouse.io/acme/jobs/12345";
    const queued = await role("Backend Intern, Summer 2027", { url, requisitionId: extractRequisitionId(url)! });
    await m.setListingQueued(queued.id, true);
    const warnings = async () => (await loadQueue("INTERNSHIP", { now: NOW }))[0].warnings;
    expect(await warnings()).toEqual([]);

    const typed = await prisma.application.create({ data: { companyName: "Acme", roleTitle: "Backend Intern", status: "APPLIED" } });
    expect(await warnings()).toEqual(["You already applied to a role with this title here."]);
    await prisma.application.update({ where: { id: typed.id }, data: { roleTitle: "SWE", applyUrl: `${url}?utm_source=x` } });
    expect(await warnings()).toEqual(["You already applied to this one: the same requisition is in your tracker."]);
  });

  it("saves the kit, and starts an unsaved one from the letterhead", async () => {
    const { loadKit, loadKitForEditing, saveKit } = await import("@/lib/apply/kit-store");
    const { saveLetterProfileFields } = await import("@/lib/coverletter/profile");
    const { DEFAULT_LETTER_PROFILE: defaults } = await import("@/lib/coverletter/profile-schema");
    await saveLetterProfileFields({ ...defaults, name: "Sam Rivera" });

    const draft = await loadKitForEditing();
    expect(draft.saved).toBe(false);
    expect(draft.kit.find((e) => e.id === "first-name")?.value).toBe("Sam");
    // A guess nobody has checked isn't offered to copy.
    expect((await loadKit()).every((e) => e.value === "")).toBe(true);

    await saveKit([{ id: "gpa", group: "school", label: "GPA", value: "3.9", track: null }]);
    expect(await loadKitForEditing()).toEqual({ saved: true, kit: await loadKit() });
    expect((await loadKit()).map((e) => e.value)).toEqual(["3.9"]);
  });
});
