import { beforeEach, describe, expect, it } from "vitest";
import { hasTestDatabase } from "../db-url";

/** Internships and full-time roles share every table, so every reader has to keep them apart. */
const hasDb = hasTestDatabase();

describe.skipIf(!hasDb)("tracks (integration)", () => {
  let prisma: (typeof import("@/lib/db"))["prisma"];
  let setting: typeof import("@/lib/track-setting");
  let query: typeof import("@/lib/listings/query");
  let mutations: typeof import("@/lib/listings/mutations");
  let tracker: typeof import("@/lib/applications/tracker");
  let commit: typeof import("@/lib/applications/commit");

  beforeEach(async () => {
    ({ prisma } = await import("@/lib/db"));
    setting = await import("@/lib/track-setting");
    query = await import("@/lib/listings/query");
    mutations = await import("@/lib/listings/mutations");
    tracker = await import("@/lib/applications/tracker");
    commit = await import("@/lib/applications/commit");
    await prisma.setting.deleteMany();
    await prisma.statusEvent.deleteMany();
    await prisma.application.deleteMany();
    await prisma.llmAssessment.deleteMany();
    await prisma.listingSource.deleteMany();
    await prisma.listing.deleteMany();
    await prisma.company.deleteMany();
  });

  let seq = 0;
  async function seed(track: "INTERNSHIP" | "FULL_TIME", opts: { likelyClosed?: boolean } = {}) {
    seq += 1;
    const company = await prisma.company.create({ data: { name: `Co ${seq}`, normalizedName: `co ${seq}` } });
    return prisma.listing.create({
      data: {
        companyId: company.id,
        track,
        title: "Software Engineer",
        normalizedTitle: "software engineer",
        dedupKey: `co-${seq}`,
        url: `https://example.test/${seq}`,
        locations: ["Atlanta, GA"],
        firstSeen: new Date(),
        lastSeen: new Date(),
        minYears: 1,
        payHourly: 60,
        ...opts,
      },
    });
  }

  it("remembers which side is showing, starting with internships", async () => {
    expect(await setting.loadTrack()).toBe("INTERNSHIP");
    await setting.saveTrack("FULL_TIME");
    expect(await setting.loadTrack()).toBe("FULL_TIME");
    await prisma.setting.update({ where: { key: setting.TRACK_KEY }, data: { value: { track: "nonsense" } } });
    expect(await setting.loadTrack()).toBe("INTERNSHIP");
  });

  it("loads one side's open listings, and closed ones only when asked", async () => {
    const open = await seed("FULL_TIME");
    const closed = await seed("FULL_TIME", { likelyClosed: true });
    const applied = await seed("FULL_TIME", { likelyClosed: true });
    await mutations.setListingStatus(applied.id, "INTERVIEW");
    await seed("INTERNSHIP");

    const ids = async (includeClosed: boolean) =>
      (await query.loadListingRows({ track: "FULL_TIME", includeClosed })).map((r) => r.id).sort();
    // One you're in process for stays, whatever happened to the posting.
    expect(await ids(false)).toEqual([open.id, applied.id].sort());
    expect(await ids(true)).toEqual([open.id, closed.id, applied.id].sort());
    expect(await query.countClosedListings("FULL_TIME")).toBe(1);
    const [row] = await query.loadListingRows({ track: "INTERNSHIP" });
    expect(row).toMatchObject({ minYears: 1, payHourly: 60 });
  });

  it("puts an application on its listing's side of the tracker", async () => {
    const full = await seed("FULL_TIME");
    const intern = await seed("INTERNSHIP");
    await mutations.setListingStatus(full.id, "APPLIED");
    await mutations.setListingStatus(intern.id, "APPLIED");
    expect((await tracker.loadTrackerApplications("FULL_TIME")).map((a) => a.listingId)).toEqual([full.id]);
    expect((await tracker.loadTrackerApplications("INTERNSHIP")).map((a) => a.listingId)).toEqual([intern.id]);
    // The export takes everything.
    expect(await tracker.loadTrackerApplications()).toHaveLength(2);

    // Typed in by hand, an application can change sides. A listing's can't.
    const typed = await prisma.application.create({ data: { companyName: "Hooli", roleTitle: "Software Engineer", status: "APPLIED" } });
    await tracker.moveApplication(typed.id, "FULL_TIME");
    expect((await tracker.loadTrackerApplications("FULL_TIME")).map((a) => a.company)).toContain("Hooli");
    const linked = await prisma.application.findFirstOrThrow({ where: { listingId: intern.id } });
    await expect(tracker.moveApplication(linked.id, "FULL_TIME")).rejects.toThrow(/belongs to a listing/);
    expect((await tracker.loadDashboardStats("FULL_TIME")).total).toBe(2);
    expect((await tracker.loadDashboardStats("INTERNSHIP")).total).toBe(1);
  });

  it("imports a linked row to its listing's side and a manual one to the side it names", async () => {
    const full = await seed("FULL_TIME");
    const row = (company: string, track: "INTERNSHIP" | "FULL_TIME") =>
      ({ company, role: "Software Engineer", track, lineNumber: 1 }) as const;
    await commit.commitImport([
      // The listing decides, whatever the row was taken for.
      { row: row("Linked", "INTERNSHIP"), listingId: full.id },
      { row: row("By hand", "FULL_TIME"), listingId: null },
      // The same company and role on the other side is another application.
      { row: row("By hand", "INTERNSHIP"), listingId: null },
    ]);
    const apps = await prisma.application.findMany({ orderBy: [{ companyName: "asc" }, { track: "asc" }] });
    expect(apps.map((a) => [a.companyName, a.track])).toEqual([
      ["By hand", "INTERNSHIP"],
      ["By hand", "FULL_TIME"],
      ["Linked", "FULL_TIME"],
    ]);
  });
});
