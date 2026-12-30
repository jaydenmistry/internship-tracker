import { beforeEach, describe, expect, it, vi } from "vitest";
import { hasTestDatabase } from "../db-url";
import type {
  AdapterResult,
  NormalizedListing,
  SourceAdapter,
} from "@/lib/ingestion/adapters/types";

// These tests need the local dev database (`npx prisma dev` + .env). They are
// integration tests: real Prisma, fake adapters, no network.
const hasDb = hasTestDatabase();

function listing(overrides: Partial<NormalizedListing> = {}): NormalizedListing {
  return {
    source: "fake-a",
    sourceUid: "uid-1",
    track: "INTERNSHIP",
    company: "Acme Corp",
    title: "Software Engineer Intern",
    url: "https://boards.greenhouse.io/acme/jobs/1111",
    locations: ["Atlanta, GA"],
    remote: false,
    terms: ["Summer 2027"],
    degrees: [],
    active: true,
    companyFaangPlus: false,
    raw: { id: "uid-1" },
    ...overrides,
  };
}

function fakeAdapter(id: string, listings: NormalizedListing[], rawPayload = "raw"): SourceAdapter {
  return {
    id,
    displayName: id,
    fetch: async (): Promise<AdapterResult> => ({ listings, rawPayload }),
  };
}

function failingAdapter(id: string): SourceAdapter {
  return {
    id,
    displayName: id,
    fetch: async () => {
      throw new Error("source exploded");
    },
  };
}

describe.skipIf(!hasDb)("ingestion pipeline (integration)", () => {
  // Imported lazily so the file can be collected even when sibling modules are
  // being authored in parallel.
  let prisma: (typeof import("@/lib/db"))["prisma"];
  let runIngestion: (typeof import("@/lib/ingestion/pipeline"))["runIngestion"];

  beforeEach(async () => {
    ({ prisma } = await import("@/lib/db"));
    ({ runIngestion } = await import("@/lib/ingestion/pipeline"));
    await prisma.statusEvent.deleteMany();
    await prisma.application.deleteMany();
    await prisma.llmAssessment.deleteMany();
    await prisma.listingSource.deleteMany();
    await prisma.listing.deleteMany();
    await prisma.company.deleteMany();
    await prisma.ingestRun.deleteMany();
  });

  const quiet = () => {};

  it("creates listings, companies, and per-source rows on a fresh run", async () => {
    const summary = await runIngestion({
      adapterOverride: [
        fakeAdapter("fake-a", [
          listing(),
          listing({
            sourceUid: "uid-2",
            company: "Globex",
            title: "Backend Intern",
            url: "https://jobs.lever.co/globex/aaaaaaaa-1111-2222-3333-444444444444",
          }),
        ]),
      ],
      skipDetail: true,
      log: quiet,
    });

    expect(summary.sources).toHaveLength(1);
    expect(summary.sources[0]).toMatchObject({ ok: true, itemsSeen: 2, itemsNew: 2 });
    expect(await prisma.listing.count()).toBe(2);
    expect(await prisma.company.count()).toBe(2);
    expect(await prisma.listingSource.count()).toBe(2);
    const run = await prisma.ingestRun.findFirstOrThrow();
    expect(run.ok).toBe(true);
    expect(run.rawGz).not.toBeNull();
    expect(run.rawSha256).toBeTruthy();
  });

  it("is idempotent: re-running the same payload updates instead of duplicating", async () => {
    const adapter = fakeAdapter("fake-a", [listing()]);
    const t1 = new Date("2026-09-18T06:00:00Z");
    const t2 = new Date("2026-09-19T06:00:00Z");
    await runIngestion({ adapterOverride: [adapter], skipDetail: true, log: quiet, now: t1 });
    const s2 = await runIngestion({ adapterOverride: [adapter], skipDetail: true, log: quiet, now: t2 });

    expect(s2.sources[0]).toMatchObject({ itemsNew: 0, itemsUpdated: 1 });
    expect(await prisma.listing.count()).toBe(1);
    const l = await prisma.listing.findFirstOrThrow();
    expect(l.firstSeen.toISOString()).toBe(t1.toISOString());
    expect(l.lastSeen.toISOString()).toBe(t2.toISOString());
    // Identical raw payload → gzip stored only once.
    const runs = await prisma.ingestRun.findMany({ orderBy: { startedAt: "asc" } });
    expect(runs[0].rawGz).not.toBeNull();
    expect(runs[1].rawGz).toBeNull();
    expect(runs[1].rawSha256).toBe(runs[0].rawSha256);
  });

  it("merges the same posting across sources and records the audit trail", async () => {
    await runIngestion({
      adapterOverride: [
        fakeAdapter("fake-a", [
          listing({ url: "https://boards.greenhouse.io/acme/jobs/1111" }),
        ]),
      ],
      skipDetail: true,
      log: quiet,
    });
    await runIngestion({
      adapterOverride: [
        fakeAdapter("fake-b", [
          listing({
            source: "fake-b",
            sourceUid: "b-77",
            // Aggregator URL: identity inconclusive vs the greenhouse URL.
            url: "https://jobright.ai/jobs/info/abc123",
          }),
        ]),
      ],
      skipDetail: true,
      log: quiet,
    });

    expect(await prisma.listing.count()).toBe(1);
    const l = await prisma.listing.findFirstOrThrow({ include: { sources: true } });
    expect(l.sources).toHaveLength(2);
    expect(l.mergedFrom).toHaveLength(1);
    expect(JSON.stringify(l.mergedFrom[0])).toContain("fake-b");
  });

  it("never merges two requisitions with differing comparable identities", async () => {
    await runIngestion({
      adapterOverride: [
        fakeAdapter("fake-a", [
          listing({ sourceUid: "uid-1", url: "https://careers.amd.com/jobs/91866?icims=1", company: "AMD", title: "Compiler Engineer Intern/Co-op" }),
          listing({ sourceUid: "uid-2", url: "https://careers.amd.com/jobs/91865?icims=1", company: "AMD", title: "Compiler Engineer Intern/Co-op" }),
        ]),
      ],
      skipDetail: true,
      log: quiet,
    });

    expect(await prisma.listing.count()).toBe(2);
    expect(await prisma.company.count()).toBe(1);
  });

  it("flags likely-closed when the listing's own sources succeed and no longer have it", async () => {
    const t1 = new Date("2026-09-18T06:00:00Z");
    const t2 = new Date("2026-09-19T06:00:00Z");
    const t3 = new Date("2026-09-20T06:00:00Z");
    await runIngestion({
      adapterOverride: [fakeAdapter("fake-a", [listing()])],
      skipDetail: true,
      log: quiet,
      now: t1,
    });

    // The source that has it fails → it says nothing about what has closed.
    let s = await runIngestion({
      adapterOverride: [failingAdapter("fake-a")],
      skipDetail: true,
      log: quiet,
      now: t2,
    });
    expect(s.likelyClosed).toBe(0);
    expect((await prisma.listing.findFirstOrThrow()).likelyClosed).toBe(false);

    // All adapters succeed and the listing is still gone → flagged, not deleted.
    s = await runIngestion({
      adapterOverride: [fakeAdapter("fake-a", [])],
      skipDetail: true,
      log: quiet,
      now: t3,
    });
    expect(s.likelyClosed).toBe(1);
    const l = await prisma.listing.findFirstOrThrow();
    expect(l.likelyClosed).toBe(true);

    // …and it comes back when the source lists it again.
    await runIngestion({
      adapterOverride: [fakeAdapter("fake-a", [listing()])],
      skipDetail: true,
      log: quiet,
    });
    expect((await prisma.listing.findFirstOrThrow()).likelyClosed).toBe(false);
  });

  it("one source failing doesn't keep another source's closed listings open", async () => {
    const other = listing({
      source: "fake-b",
      sourceUid: "b-1",
      company: "Globex",
      url: "https://jobs.lever.co/globex/aaaaaaaa-1111-2222-3333-444444444444",
    });
    const run = (adapterOverride: SourceAdapter[], now: string) =>
      runIngestion({ adapterOverride, skipDetail: true, log: quiet, now: new Date(now) });
    await run([fakeAdapter("fake-a", [listing()]), fakeAdapter("fake-b", [other])], "2026-09-18T06:00:00Z");
    const s = await run([fakeAdapter("fake-a", []), failingAdapter("fake-b")], "2026-09-19T06:00:00Z");

    expect(s.likelyClosed).toBe(1);
    const closed = await prisma.listing.findMany({ select: { likelyClosed: true, company: { select: { name: true } } } });
    expect(Object.fromEntries(closed.map((l) => [l.company.name, l.likelyClosed]))).toEqual({
      "Acme Corp": true,
      Globex: false,
    });
  });

  describe("a source that shows only its newest postings", () => {
    const T0 = new Date("2026-12-01T06:00:00Z");
    const after = (hours: number) => new Date(T0.getTime() + hours * 60 * 60 * 1000);
    const DAY = 24;
    /** What each posting's own page would say; anything not here is still up. */
    let pages: Record<string, boolean | null | Error>;
    let asked: string[];
    const newest = (...shown: NormalizedListing[]): SourceAdapter => ({
      ...fakeAdapter("newest", shown),
      stillOpen: async (url) => {
        asked.push(url.split("/").at(-1)!);
        const answer = pages[url.split("/").at(-1)!];
        if (answer instanceof Error) throw answer;
        return answer === undefined ? true : answer;
      },
    });
    const role = (id: string, over: Partial<NormalizedListing> = {}) =>
      listing({ source: "newest", sourceUid: id, company: `Co ${id}`, url: `https://list.example.com/${id}`, ...over });
    const run = (now: Date, ...adapters: SourceAdapter[]) =>
      runIngestion({ adapterOverride: adapters, now, skipDetail: true, log: quiet, sleep: async () => {} });
    const state = async (id: string) =>
      (await prisma.listing.findFirstOrThrow({ where: { url: { endsWith: `/${id}` } } })).likelyClosed ? "closed" : "open";

    beforeEach(() => {
      pages = {};
      asked = [];
    });

    it("keeps a role that dropped off it, until the role's own page says it has closed", async () => {
      await run(T0, newest(role("a")));
      await run(after(1), newest(role("b")));
      expect(asked).toEqual([]);
      expect(await state("a")).toBe("open");

      await run(after(6 * DAY), newest(role("b")));
      expect(asked).toEqual(["a"]);
      expect(await state("a")).toBe("open");
      // The answer holds for a few days.
      await run(after(9 * DAY), newest(role("b")));
      expect(asked).toEqual(["a"]);

      pages.a = false;
      await run(after(12 * DAY), newest(role("b")));
      expect(await state("a")).toBe("closed");
      await run(after(20 * DAY), newest(role("b")));
      expect(asked).toEqual(["a", "a"]);
    });

    it("brings back roles that were marked closed only for dropping off", async () => {
      await run(T0, newest(role("up"), role("down"), role("phd")));
      const closed = (reasons: string[]) => ({ likelyClosed: true, disqualified: true, disqualifyReasons: reasons, scoringConfigHash: "x" });
      await prisma.listing.updateMany({ data: closed(["posting likely closed"]) });
      await prisma.listing.updateMany({ where: { url: { endsWith: "/phd" } }, data: closed(["for PhD students", "posting likely closed"]) });
      pages.down = false;
      await run(after(6 * DAY), newest(role("new")));
      expect(await state("up")).toBe("open");
      // Scored again, so "posting likely closed" comes off it.
      expect((await prisma.listing.findFirstOrThrow({ where: { url: { endsWith: "/up" } } })).scoringConfigHash).toBeNull();
      expect(await state("down")).toBe("closed");
      // Ruled out either way: not worth a request.
      expect(asked.sort()).toEqual(["down", "up"]);
      expect(await state("phd")).toBe("closed");
    });

    it("lets go of a role nobody asks about, and of one whose page never answers", async () => {
      await run(T0, newest(role("ruled-out"), role("silent")));
      await prisma.listing.updateMany({ where: { url: { endsWith: "/ruled-out" } }, data: { disqualified: true } });
      pages.silent = null;
      await run(after(9 * DAY), newest(role("new")));
      expect([await state("ruled-out"), await state("silent")]).toEqual(["open", "open"]);
      await run(after(13 * DAY), newest(role("new")));
      expect([await state("ruled-out"), await state("silent")]).toEqual(["closed", "closed"]);
      expect(asked).not.toContain("ruled-out");
    });

    it("doesn't ask when another list still has the role, or when the user cleared it", async () => {
      const elsewhere = fakeAdapter("fake-a", [listing({ company: "Co both", url: "https://jobs.example.com/both" })]);
      await run(T0, newest(role("both"), role("cleared")), elsewhere);
      await prisma.listing.updateMany({ where: { url: { endsWith: "/cleared" } }, data: { dismissed: true } });
      await run(after(6 * DAY), newest(role("new")), elsewhere);
      expect(asked).toEqual([]);
    });

    it("asks about software roles at the best companies first", async () => {
      await run(T0, newest(role("other", { title: "Marketing Intern" }), role("fine"), role("best")));
      await prisma.company.updateMany({ where: { name: "Co best" }, data: { sweTier: 1 } });
      await prisma.company.updateMany({ where: { name: { in: ["Co fine", "Co other"] } }, data: { sweTier: 3 } });
      await run(after(6 * DAY), newest(role("new")));
      expect(asked).toEqual(["best", "fine", "other"]);
    });

    it("stops at once when the site asks it to, and carries on next run", async () => {
      const { SiteRefusedError } = await import("@/lib/ingestion/adapters/types");
      await run(T0, newest(role("r1"), role("r2"), role("r3")));
      await prisma.company.updateMany({ where: { name: "Co r1" }, data: { sweTier: 1 } });
      pages.r1 = new SiteRefusedError("fewer requests, please");
      await run(after(6 * DAY), newest(role("new")));
      expect(asked).toEqual(["r1"]);
      pages = {};
      await run(after(6 * DAY + 1), newest(role("new")));
      expect(asked.slice(1).sort()).toEqual(["r1", "r2", "r3"]);
    });

    it("gives up for the run when page after page won't say", async () => {
      const many = Array.from({ length: 9 }, (_, i) => role(`r${i}`));
      for (const r of many) pages[r.sourceUid] = null;
      await run(T0, newest(...many));
      await run(after(6 * DAY), newest(role("new")));
      expect(asked).toHaveLength(5);
    });
  });

  it("never adds a posting that had already closed, but still follows one it knows", async () => {
    const adapter = (active: boolean) => fakeAdapter("fake-a", [listing({ active })]);
    const first = await runIngestion({ adapterOverride: [adapter(false)], skipDetail: true, log: quiet });
    expect(first.sources[0]).toMatchObject({ itemsSeen: 0, itemsNew: 0 });
    expect(await prisma.listing.count()).toBe(0);

    await runIngestion({ adapterOverride: [adapter(true)], skipDetail: true, log: quiet });
    const closed = await runIngestion({ adapterOverride: [adapter(false)], skipDetail: true, log: quiet });
    expect(closed.likelyClosed).toBe(1);
    expect((await prisma.listing.findFirstOrThrow()).likelyClosed).toBe(true);
  });

  it("keeps an internship and a full-time role apart, even with the same title and place", async () => {
    const twin = listing({
      source: "fake-b",
      sourceUid: "b-1",
      track: "FULL_TIME",
      url: "https://jobright.ai/jobs/info/abc123",
    });
    await runIngestion({
      adapterOverride: [fakeAdapter("fake-a", [listing()]), fakeAdapter("fake-b", [twin])],
      skipDetail: true,
      log: quiet,
    });
    const rows = await prisma.listing.findMany({ orderBy: { track: "asc" }, select: { track: true, dedupKey: true } });
    expect(rows.map((r) => r.track)).toEqual(["INTERNSHIP", "FULL_TIME"]);
    expect(rows[0].dedupKey).toBe(rows[1].dedupKey);
  });

  it("still merges one requisition that two lists file differently", async () => {
    await runIngestion({
      adapterOverride: [
        fakeAdapter("fake-a", [listing()]),
        fakeAdapter("fake-b", [listing({ source: "fake-b", sourceUid: "b-1", track: "FULL_TIME" })]),
      ],
      skipDetail: true,
      log: quiet,
    });
    const rows = await prisma.listing.findMany({ include: { sources: true } });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ track: "INTERNSHIP" });
    expect(rows[0].sources).toHaveLength(2);
  });

  it("merges one job-board posting that two lists file under different company names", async () => {
    const id = "4fdf0ad2-7cc7-465d-8045-80adf42e90f1";
    const run = (n: string, company: string, url: string) =>
      fakeAdapter(`fake-${n}`, [listing({ source: `fake-${n}`, sourceUid: n, company, url })]);
    await runIngestion({
      adapterOverride: [
        run("a", "Netic", `https://jobs.ashbyhq.com/netic/${id}/application?embed=true`),
        run("b", "Cybernetic Labs", `https://jobs.ashbyhq.com/netic/${id}`),
        // The same number on another company's own site proves nothing.
        run("c", "Unrelated", `https://careers.unrelated.com/jobs?gh_jid=77`),
        run("d", "Another", `https://careers.another.com/jobs?gh_jid=77`),
      ],
      skipDetail: true,
      log: quiet,
    });
    const rows = await prisma.listing.findMany({ include: { company: true, sources: true }, orderBy: { firstSeen: "asc" } });
    expect(rows.map((r) => [r.company.name, r.sources.length]).sort()).toEqual([["Another", 1], ["Netic", 2], ["Unrelated", 1]]);
    expect(JSON.stringify(rows.find((r) => r.company.name === "Netic")!.mergedFrom)).toContain("same job board");
  });

  it("catches up a listing whose place wasn't recognised when it was created", async () => {
    const adapter = fakeAdapter("fake-a", [listing({ locations: ["London, UK", "NYC"] })]);
    await runIngestion({ adapterOverride: [adapter], skipDetail: true, log: quiet });
    await prisma.listing.updateMany({ data: { countries: ["UK"], scoringConfigHash: "scored" } });
    await runIngestion({ adapterOverride: [adapter], skipDetail: true, log: quiet });
    const l = await prisma.listing.findFirstOrThrow();
    expect(l.countries).toEqual(["UK", "US"]);
    // Where it is counts toward the score, so it has to be scored again…
    expect(l.scoringConfigHash).toBeNull();
    await prisma.listing.updateMany({ data: { scoringConfigHash: "scored" } });
    await runIngestion({ adapterOverride: [adapter], skipDetail: true, log: quiet });
    // …once.
    expect((await prisma.listing.findFirstOrThrow()).scoringConfigHash).toBe("scored");
  });

  it("adds a term that turns up later, from the same source or another, and has the role scored again", async () => {
    const run = async (item: NormalizedListing) => {
      await prisma.listing.updateMany({ data: { scoringConfigHash: "scored" } });
      await runIngestion({ adapterOverride: [fakeAdapter(item.source, [item])], skipDetail: true, log: quiet });
      const { terms, scoringConfigHash } = await prisma.listing.findFirstOrThrow();
      return { terms, scored: scoringConfigHash === "scored" };
    };
    await run(listing({ terms: [] }));
    // The list that merges in second knows when it runs; the first never said.
    const other = { source: "fake-b", sourceUid: "b-1", url: "https://jobright.ai/jobs/info/abc123" };
    expect(await run(listing({ ...other, terms: ["Summer 2027"] }))).toEqual({ terms: ["Summer 2027"], scored: false });
    // The employer opens another term.
    expect(await run(listing({ ...other, terms: ["Summer 2027", "Fall 2027"] }))).toEqual({ terms: ["Summer 2027", "Fall 2027"], scored: false });
    // Nothing new, so nothing to score again; and one source's silence takes nothing away.
    expect(await run(listing({ terms: [] }))).toEqual({ terms: ["Summer 2027", "Fall 2027"], scored: true });
    expect(await prisma.listing.count()).toBe(1);
  });

  it("saves a role whose source text carries a zero byte", async () => {
    const withZero = listing({
      postingText: "Build\0 services",
      raw: { id: "uid-1", description: "Build\0 services", tags: ["go\0"] },
    });
    for (let run = 0; run < 2; run++) {
      const summary = await runIngestion({ adapterOverride: [fakeAdapter("fake-a", [withZero])], skipDetail: true, log: quiet });
      expect(summary.sources[0].itemsFailed).toBe(0);
    }
    const saved = await prisma.listing.findFirstOrThrow({ include: { sources: true } });
    expect(saved.postingText).toBe("Build services");
    expect(saved.sources[0].raw).toEqual({ id: "uid-1", description: "Build services", tags: ["go"] });
  });

  it("persists the raw payload even when the adapter crashes after fetching", async () => {
    const crashingAfterFetch: SourceAdapter = {
      id: "fake-crash",
      displayName: "fake-crash",
      fetch: async (ctx) => {
        await ctx.saveRaw?.("payload-before-parse");
        throw new Error("parser exploded");
      },
    };
    const summary = await runIngestion({
      adapterOverride: [crashingAfterFetch],
      skipDetail: true,
      log: quiet,
    });
    expect(summary.sources[0]).toMatchObject({ ok: false });
    const run = await prisma.ingestRun.findFirstOrThrow({ where: { source: "fake-crash" } });
    expect(run.ok).toBe(false);
    expect(run.error).toContain("parser exploded");
    expect(run.rawGz).not.toBeNull();
    expect(run.rawSha256).toBeTruthy();
  });

  it("keeps one payload every few hours, and always the first of a run that went wrong", async () => {
    const start = new Date("2026-12-27T06:00:00Z");
    const crashing: SourceAdapter = {
      id: "fake-a",
      displayName: "fake-a",
      fetch: async (ctx) => {
        await ctx.saveRaw?.(`crash at ${ctx.now.toISOString()}`);
        throw new Error("parser exploded");
      },
    };
    const kept: Record<number, boolean> = {};
    for (const hour of [0, 1, 2, 3, 4, 7, 8]) {
      const now = new Date(start.getTime() + hour * 60 * 60 * 1000);
      const adapter = hour === 2 || hour === 3 ? crashing : fakeAdapter("fake-a", [listing()], `payload ${hour}`);
      await runIngestion({ adapterOverride: [adapter], now, skipDetail: true, log: quiet });
      const run = await prisma.ingestRun.findFirstOrThrow({ where: { startedAt: now } });
      expect(run.rawSha256).toBeTruthy();
      kept[hour] = run.rawGz !== null;
    }
    expect(kept).toEqual({ 0: true, 1: false, 2: true, 3: false, 4: false, 7: true, 8: false });
  });

  it("records adapter failures on IngestRun and continues with other sources", async () => {
    const summary = await runIngestion({
      adapterOverride: [failingAdapter("fake-bad"), fakeAdapter("fake-a", [listing()])],
      skipDetail: true,
      log: quiet,
    });
    expect(summary.sources.find((s) => s.source === "fake-bad")).toMatchObject({ ok: false });
    expect(summary.sources.find((s) => s.source === "fake-a")).toMatchObject({ ok: true });
    const bad = await prisma.ingestRun.findFirstOrThrow({ where: { source: "fake-bad" } });
    expect(bad.ok).toBe(false);
    expect(bad.error).toContain("source exploded");
    expect(await prisma.listing.count()).toBe(1);
  });

  it("runs the detail stage and records fetch status", async () => {
    const fetchStub: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
      if (url.includes("boards-api.greenhouse.io")) {
        return new Response(
          JSON.stringify({
            id: 1111,
            title: "Software Engineer Intern",
            content: "&lt;p&gt;Build Go and TypeScript services.&lt;/p&gt;",
            application_deadline: null,
            requisition_id: "SWE-1111",
            location: { name: "Atlanta, GA" },
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response("not found", { status: 404 });
    };

    await runIngestion({
      adapterOverride: [fakeAdapter("fake-a", [listing()])],
      fetchImpl: fetchStub,
      log: quiet,
    });

    const l = await prisma.listing.findFirstOrThrow();
    expect(l.detailFetchedAt).not.toBeNull();
    expect(l.atsKind).toBe("greenhouse");
    expect(l.detailFetchStatus).toBe("ok");
    expect(l.postingText).toContain("Go and TypeScript");
  });
  it("retries a temporary failure the next day, and never refetches a posting that is gone", async () => {
    const { runDetailFetch } = await import("@/lib/ingestion/pipeline");
    const ids = [2001, 2002, 2003, 2004];
    await runIngestion({
      adapterOverride: [
        fakeAdapter(
          "fake-a",
          ids.map((id) =>
            listing({
              sourceUid: `uid-${id}`,
              title: `Software Engineer Intern ${id}`,
              url: `https://boards.greenhouse.io/acme/jobs/${id}`,
              raw: { id },
            }),
          ),
        ),
      ],
      skipDetail: true,
      log: quiet,
    });

    const now = new Date("2026-10-20T06:00:00Z");
    const daysAgo = (n: number) => new Date(now.getTime() - n * 86_400_000);
    const set = (id: number, detailFetchStatus: string, detailFetchedAt: Date) =>
      prisma.listing.updateMany({ where: { url: `https://boards.greenhouse.io/acme/jobs/${id}` }, data: { detailFetchStatus, detailFetchedAt } });
    await set(2001, "http_429", daysAgo(2)); // temporary, a day old → retry
    await set(2002, "gone", daysAgo(30)); // taken down → never again
    await set(2003, "parse_failed", daysAgo(2)); // not temporary, inside the window → wait
    await set(2004, "http_503", new Date(now.getTime() - 3_600_000)); // temporary, but only an hour ago → wait

    const fetched: string[] = [];
    const fetchStub: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
      fetched.push(url);
      return new Response(JSON.stringify({ content: "&lt;p&gt;Build things.&lt;/p&gt;" }), { status: 200 });
    };
    const summary = await runDetailFetch({ now, fetchImpl: fetchStub, selector: () => true, log: quiet });

    expect(summary.fetched).toBe(1);
    expect(fetched).toEqual(["https://boards-api.greenhouse.io/v1/boards/acme/jobs/2001"]);
    const retried = await prisma.listing.findFirstOrThrow({ where: { url: { endsWith: "/2001" } } });
    expect(retried.detailFetchStatus).toBe("ok");
    expect(retried.postingText).toContain("Build things.");
  });

  describe("a site that refuses (HTTP 429)", () => {
    /** `count` postings at as many companies on Workday, better ones later, and one on Greenhouse. */
    async function seedWorkday(count: number) {
      const numbers = Array.from({ length: count }, (_, i) => i + 1);
      const jobs = numbers.map((n) =>
        listing({
          sourceUid: `wd-${n}`,
          company: `Co${n}`,
          title: `Software Engineer Intern ${n}`,
          url: `https://co${n}.wd1.myworkdayjobs.com/Careers/job/Atlanta/Role_R${1000 + n}`,
          raw: { n },
        }),
      );
      const elsewhere = listing({ sourceUid: "gh", company: "Globex", url: "https://boards.greenhouse.io/globex/jobs/77" });
      await runIngestion({ adapterOverride: [fakeAdapter("fake-a", [...jobs, elsewhere])], now: NOW, skipDetail: true, log: quiet });
      for (const n of numbers) {
        await prisma.listing.updateMany({ where: { url: { endsWith: `R${1000 + n}` } }, data: { gateScore: 30 + n } });
      }
    }
    const NOW = new Date("2026-12-27T08:00:00Z");
    const hoursLater = (h: number) => new Date(NOW.getTime() + h * 60 * 60 * 1000);

    /** Runs the detail stage; `refuses` decides by how many Workday requests came before. */
    async function fetchDetails(refuses: (nth: number) => boolean, now = NOW) {
      const { runDetailFetch } = await import("@/lib/ingestion/pipeline");
      const asked: string[] = [];
      const waits: number[] = [];
      const fetchImpl: typeof fetch = async (input) => {
        const url = String(input);
        if (url.endsWith("/robots.txt")) return new Response("", { status: 404 });
        const company = new URL(url).hostname.split(".")[0];
        const nth = asked.filter((a) => a.startsWith("co")).length;
        asked.push(company);
        if (!company.startsWith("co")) {
          return new Response(JSON.stringify({ content: "&lt;p&gt;Build things.&lt;/p&gt;" }), { status: 200 });
        }
        return refuses(nth)
          ? new Response("slow down", { status: 429 })
          : new Response(JSON.stringify({ jobPostingInfo: { jobDescription: "<p>Build things.</p>" } }), { status: 200 });
      };
      await runDetailFetch({ now, fetchImpl, selector: () => true, log: quiet, sleep: async (ms) => void waits.push(ms) });
      return { workday: asked.filter((a) => a.startsWith("co")), asked, waits };
    }

    it("is asked more and more slowly, and left for the next run after a long streak", async () => {
      await seedWorkday(10);
      const { workday, asked, waits } = await fetchDetails(() => true);
      // Eight companies, one site. Best first, whatever order they arrived in.
      expect(workday).toEqual(["co10", "co9", "co8", "co7", "co6", "co5", "co4", "co3"]);
      expect(waits).toEqual(expect.arrayContaining([1000, 2000, 4000, 8000, 16_000, 32_000, 60_000]));
      expect(asked).toContain("boards-api");
      const left = await prisma.listing.findMany({ where: { detailFetchedAt: null }, orderBy: { gateScore: "asc" } });
      expect(left.map((l) => l.gateScore)).toEqual([31, 32]);
    });

    it("isn't given up on while it still answers some", async () => {
      await seedWorkday(12);
      // Three refusals to every answer.
      const { workday } = await fetchDetails((nth) => nth % 4 !== 3);
      expect(workday).toHaveLength(12);
      expect(await prisma.listing.count({ where: { url: { contains: "workday" }, detailFetchStatus: "ok" } })).toBe(3);
    });

    it("gets the refused ones again a few hours later, not the next day", async () => {
      await seedWorkday(1);
      expect((await fetchDetails(() => true)).workday).toHaveLength(1);
      expect((await fetchDetails(() => false, hoursLater(2))).workday).toHaveLength(0);
      expect((await fetchDetails(() => false, hoursLater(4))).workday).toHaveLength(1);
      expect((await prisma.listing.findFirstOrThrow({ where: { url: { contains: "workday" } } })).detailFetchStatus).toBe("ok");
    });
  });

  it("gives no site more than half of a run, so a long queue can't keep the others waiting", async () => {
    const { runDetailFetch } = await import("@/lib/ingestion/pipeline");
    const at = (n: number, url: string) => listing({ sourceUid: `u${n}`, company: `Co${n}`, url });
    await runIngestion({
      adapterOverride: [
        fakeAdapter("fake-a", [
          ...[1, 2, 3, 4, 5].map((n) => at(n, `https://co${n}.wd5.myworkdayjobs.com/x/job/Atlanta/Role_R${1000 + n}`)),
          at(6, "https://boards.greenhouse.io/globex/jobs/77"),
        ]),
      ],
      skipDetail: true,
      log: quiet,
    });
    await prisma.listing.updateMany({ where: { url: { contains: "workday" } }, data: { gateScore: 90 } });
    await prisma.listing.updateMany({ where: { url: { contains: "greenhouse" } }, data: { gateScore: 40 } });
    vi.stubEnv("DETAIL_MAX_PER_RUN", "4");
    try {
      const asked = new Set<string>();
      const fetchStub: typeof fetch = async (input) => {
        if (!String(input).endsWith("/robots.txt")) asked.add(new URL(String(input)).hostname);
        return new Response("", { status: 404 });
      };
      await runDetailFetch({ fetchImpl: fetchStub, selector: () => true, log: quiet, sleep: async () => {} });
      expect([...asked].filter((h) => h.includes("workday"))).toHaveLength(2);
      expect([...asked].some((h) => h.includes("greenhouse"))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
