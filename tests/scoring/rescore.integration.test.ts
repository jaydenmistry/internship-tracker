import { createHash } from "node:crypto";
import { hasTestDatabase } from "../db-url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { DraftClientError } from "@/lib/claude/draftClient";
import { ratingKey } from "@/lib/scoring/company";
import type { LlmClient } from "@/lib/scoring/llm";

// Integration tests for the scoring orchestration layer: real Prisma, real
// config file, mocked Claude client. Needs the local dev database.
const hasDb = hasTestDatabase();

const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");

/** A client that returns a fixed adjustment and counts calls. */
function mockClient(adjustment: number, rationale = "Strong backend and infrastructure focus.") {
  const create = vi.fn(async () => JSON.stringify({ adjustment, rationale }));
  return { client: { complete: create } satisfies LlmClient, create };
}

function failingClient(error: Error = new Error("call exploded")) {
  const create = vi.fn(async (): Promise<string> => {
    throw error;
  });
  return { client: { complete: create } satisfies LlmClient, create };
}

describe.skipIf(!hasDb)("scoring orchestration (integration)", () => {
  let prisma: (typeof import("@/lib/db"))["prisma"];
  let rescoreListings: (typeof import("@/lib/scoring/rescore"))["rescoreListings"];
  let assessOneListing: (typeof import("@/lib/scoring/rescore"))["assessOneListing"];
  let orchestrationSettings: (typeof import("@/lib/scoring/rescore"))["orchestrationSettings"];
  let requestReread: (typeof import("@/lib/scoring/rescore"))["requestReread"];
  let loadScoringConfig: (typeof import("@/lib/scoring/config"))["loadScoringConfig"];

  beforeEach(async () => {
    ({ prisma } = await import("@/lib/db"));
    ({ rescoreListings, orchestrationSettings, assessOneListing, requestReread } = await import(
      "@/lib/scoring/rescore"
    ));
    ({ loadScoringConfig } = await import("@/lib/scoring/config"));
    await prisma.setting.deleteMany();
    await prisma.statusEvent.deleteMany();
    await prisma.application.deleteMany();
    await prisma.llmAssessment.deleteMany();
    await prisma.listingSource.deleteMany();
    await prisma.listing.deleteMany();
    await prisma.company.deleteMany();
    await prisma.ingestRun.deleteMany();
  });

  const quiet = () => {};

  async function makeListing(
    opts: {
      title?: string;
      company?: string;
      faangPlus?: boolean;
      /** Rated by default, so a run makes no rating call; null = not rated yet. */
      sweTier?: number | null;
      postingText?: string | null;
      locations?: string[];
      countries?: string[];
      remote?: boolean;
      degrees?: string[];
      likelyClosed?: boolean;
      postedAt?: Date | null;
      // Pre-set scoring state, to isolate stage 2 from stage 1.
      ruleScore?: number;
      scoringConfigHash?: string;
      disqualified?: boolean;
      track?: "INTERNSHIP" | "FULL_TIME";
    } = {},
  ) {
    const name = opts.company ?? "Acme Corp";
    const normalizedName = name.toLowerCase().replace(/[^a-z0-9 ]/g, "").trim();
    const company = await prisma.company.upsert({
      where: { normalizedName },
      create: {
        name,
        normalizedName,
        faangPlus: opts.faangPlus ?? false,
        ...(opts.sweTier === null
          ? {}
          : {
              sweTier: opts.sweTier ?? 3,
              sweTierKey: ratingKey(orchestrationSettings(loadScoringConfig().config).llmOptions),
            }),
      },
      update: {},
    });
    const title = opts.title ?? "Software Engineer Intern";
    const text = opts.postingText === undefined ? "Build Go services on Kubernetes." : opts.postingText;
    return prisma.listing.create({
      data: {
        companyId: company.id,
        track: opts.track ?? "INTERNSHIP",
        title,
        normalizedTitle: title.toLowerCase(),
        dedupKey: `${normalizedName}|${title.toLowerCase()}|${Math.random()}`,
        locations: opts.locations ?? ["Atlanta, GA"],
        countries: opts.countries ?? ["US"],
        remote: opts.remote ?? false,
        url: `https://boards.greenhouse.io/acme/jobs/${Math.floor(Math.random() * 1e9)}`,
        terms: ["Summer 2027"],
        degrees: opts.degrees ?? [],
        postingText: text,
        postingTextHash: text ? sha256(text) : null,
        postedAt: opts.postedAt === undefined ? new Date() : opts.postedAt,
        firstSeen: new Date(),
        lastSeen: new Date(),
        likelyClosed: opts.likelyClosed ?? false,
        ...(opts.ruleScore !== undefined ? { ruleScore: opts.ruleScore, finalScore: opts.ruleScore } : {}),
        // A pre-stamped hash AND a fresh scoredAt are both needed to keep
        // stage 1 away: it also reclaims rows whose scores have aged out.
        ...(opts.scoringConfigHash
          ? { scoringConfigHash: opts.scoringConfigHash, scoredAt: new Date() }
          : {}),
        ...(opts.disqualified !== undefined ? { disqualified: opts.disqualified } : {}),
      },
    });
  }

  it("stage 1 scores every listing and stamps the config hash", async () => {
    await makeListing();
    await makeListing({ title: "Backend Infrastructure Intern" });

    const summary = await rescoreListings({ skipLlm: true, log: quiet });

    expect(summary.scored).toBe(2);
    const listings = await prisma.listing.findMany();
    for (const l of listings) {
      expect(l.ruleScore).not.toBeNull();
      expect(l.finalScore).toBe(l.ruleScore);
      expect(l.scoringConfigHash).toBe(summary.configHash);
      expect(l.scoredAt).not.toBeNull();
      expect(l.scoreBreakdown).toBeTruthy();
    }
  });

  it("skips listings already scored with the current config, and rescores when the hash changes", async () => {
    await makeListing();
    const first = await rescoreListings({ skipLlm: true, log: quiet });
    expect(first.scored).toBe(1);

    // Same config → nothing to do.
    const second = await rescoreListings({ skipLlm: true, log: quiet });
    expect(second.scored).toBe(0);

    // Simulating an edited config file: a different stored hash means stale.
    await prisma.listing.updateMany({ data: { scoringConfigHash: "stale-hash" } });
    const third = await rescoreListings({ skipLlm: true, log: quiet });
    expect(third.scored).toBe(1);
    expect(third.configHash).toBe(first.configHash);
  });

  it("scores every row when paginating, even though writes remove rows from the query", async () => {
    // Regression: Prisma's `cursor` cannot position itself once the cursor row
    // stops matching the filter, which silently skipped whole batches.
    for (let i = 0; i < 7; i += 1) await makeListing({ title: `Backend Intern ${i}` });

    const first = await rescoreListings({ skipLlm: true, batchSize: 2, log: quiet });
    expect(first.scored).toBe(7);
    expect(await prisma.listing.count({ where: { scoringConfigHash: null } })).toBe(0);

    const second = await rescoreListings({ skipLlm: true, batchSize: 2, log: quiet });
    expect(second.scored).toBe(0);
  });

  it("force rescores everything regardless of stored hash", async () => {
    await makeListing();
    await rescoreListings({ skipLlm: true, log: quiet });
    const forced = await rescoreListings({ skipLlm: true, force: true, log: quiet });
    expect(forced.scored).toBe(1);
  });

  it("disqualifies closed listings and zeroes their score while keeping the breakdown", async () => {
    await makeListing({ likelyClosed: true });
    await rescoreListings({ skipLlm: true, log: quiet });
    const l = await prisma.listing.findFirstOrThrow();
    expect(l.disqualified).toBe(true);
    expect(l.ruleScore).toBe(0);
    expect(l.finalScore).toBe(0);
    expect(l.disqualifyReasons.length).toBeGreaterThan(0);
    expect(l.scoreBreakdown).toBeTruthy();
  });

  it("stage 2 calls Claude for high scorers, caches by text hash, and applies the adjustment", async () => {
    const { config } = loadScoringConfig();
    const { llmMin } = orchestrationSettings(config);
    const hash = (await rescoreListings({ skipLlm: true, log: quiet })).configHash;

    // Pre-stamped so stage 1 leaves it alone: isolates stage-2 behavior.
    const listing = await makeListing({ ruleScore: llmMin + 1, scoringConfigHash: hash });

    const { client, create } = mockClient(10);
    const first = await rescoreListings({ llmClient: client, log: quiet });
    expect(create).toHaveBeenCalledTimes(1);
    expect(first.llmCalls).toBe(1);

    const scored = await prisma.listing.findUniqueOrThrow({ where: { id: listing.id } });
    expect(scored.llmAdjustment).toBe(10);
    expect(scored.finalScore).toBe(llmMin + 1 + 10);
    expect(await prisma.llmAssessment.count()).toBe(1);

    // Second run: unchanged text → cache hit, no new call.
    const second = await rescoreListings({ llmClient: client, log: quiet });
    expect(create).toHaveBeenCalledTimes(1);
    expect(second.llmCacheHits).toBe(1);
    expect(second.llmCalls).toBe(0);
  });

  it("stage 2 skips listings with no posting text", async () => {
    const { config } = loadScoringConfig();
    const { llmMin } = orchestrationSettings(config);
    const hash = (await rescoreListings({ skipLlm: true, log: quiet })).configHash;
    await makeListing({ ruleScore: llmMin + 1, scoringConfigHash: hash, postingText: null });

    const { client, create } = mockClient(10);
    const summary = await rescoreListings({ llmClient: client, log: quiet });
    expect(create).not.toHaveBeenCalled();
    expect(summary.llmCalls).toBe(0);
  });

  it("stage 2 skips listings below the threshold and disqualified ones", async () => {
    const { config } = loadScoringConfig();
    const { llmMin } = orchestrationSettings(config);
    const hash = (await rescoreListings({ skipLlm: true, log: quiet })).configHash;
    await makeListing({ ruleScore: Math.max(0, llmMin - 5), scoringConfigHash: hash });
    await makeListing({ ruleScore: llmMin + 1, scoringConfigHash: hash, disqualified: true });

    const { client, create } = mockClient(10);
    await rescoreListings({ llmClient: client, log: quiet });
    expect(create).not.toHaveBeenCalled();
  });

  it("an LLM failure leaves the stage-1 score standing", async () => {
    const { config } = loadScoringConfig();
    const { llmMin } = orchestrationSettings(config);
    const hash = (await rescoreListings({ skipLlm: true, log: quiet })).configHash;
    const listing = await makeListing({ ruleScore: llmMin + 1, scoringConfigHash: hash });

    const { client } = failingClient();
    const summary = await rescoreListings({ llmClient: client, log: quiet });

    expect(summary.llmFailures).toBe(1);
    const l = await prisma.listing.findUniqueOrThrow({ where: { id: listing.id } });
    expect(l.llmAdjustment).toBeNull();
    expect(l.finalScore).toBe(llmMin + 1);
    expect(await prisma.llmAssessment.count()).toBe(0);
  });

  it("respects the per-run call cap", async () => {
    const { config } = loadScoringConfig();
    const { llmMin } = orchestrationSettings(config);
    const hash = (await rescoreListings({ skipLlm: true, log: quiet })).configHash;
    for (let i = 0; i < 3; i += 1) {
      await makeListing({
        title: `Backend Intern ${i}`,
        ruleScore: llmMin + 1,
        scoringConfigHash: hash,
        postingText: `Distinct posting text ${i} about Go and Kubernetes.`,
      });
    }

    const { client, create } = mockClient(5);
    const summary = await rescoreListings({ llmClient: client, maxLlmCalls: 2, log: quiet });
    expect(create).toHaveBeenCalledTimes(2);
    expect(summary.llmCalls).toBe(2);
  });

  it("clamps the adjusted final score into 0–100", async () => {
    const { config } = loadScoringConfig();
    const { llmMin } = orchestrationSettings(config);
    const hash = (await rescoreListings({ skipLlm: true, log: quiet })).configHash;
    const listing = await makeListing({ ruleScore: 98, scoringConfigHash: hash });
    void llmMin;

    const { client } = mockClient(15);
    await rescoreListings({ llmClient: client, log: quiet });
    const l = await prisma.listing.findUniqueOrThrow({ where: { id: listing.id } });
    expect(l.finalScore).toBe(100);
  });
  it("stage 2 re-applies a saved assessment below llmMin, but never makes a new call there", async () => {
    const { config } = loadScoringConfig();
    const { llmMin } = orchestrationSettings(config);
    const hash = (await rescoreListings({ skipLlm: true, log: quiet })).configHash;
    const low = Math.max(0, llmMin - 5);
    const assessed = await makeListing({ ruleScore: low, scoringConfigHash: hash, postingText: "Assessed by hand." });
    await prisma.llmAssessment.create({
      data: { listingId: assessed.id, textHash: sha256("Assessed by hand."), adjustment: 7, rationale: "r", model: "m" },
    });
    await makeListing({ ruleScore: low, scoringConfigHash: hash, postingText: "Never assessed." });

    const { client, create } = mockClient(10);
    const summary = await rescoreListings({ llmClient: client, log: quiet });
    expect(create).not.toHaveBeenCalled();
    expect(summary.llmCacheHits).toBe(1);
    const l = await prisma.listing.findUniqueOrThrow({ where: { id: assessed.id } });
    expect(l.llmAdjustment).toBe(7);
    expect(l.finalScore).toBe(low + 7);
  });

  describe("when Claude is unavailable", () => {
    /** Five high scorers to assess, then a lower one that has an assessment. */
    async function seed() {
      const { llmMin } = orchestrationSettings(loadScoringConfig().config);
      const hash = (await rescoreListings({ skipLlm: true, log: quiet })).configHash;
      for (let i = 0; i < 5; i += 1) {
        await makeListing({ ruleScore: llmMin + 9, scoringConfigHash: hash, postingText: `Distinct posting ${i}.` });
      }
      const assessed = await makeListing({ ruleScore: llmMin + 1, scoringConfigHash: hash, postingText: "Saved." });
      await prisma.llmAssessment.create({
        data: { listingId: assessed.id, textHash: sha256("Saved."), adjustment: 7, rationale: "r", model: "m" },
      });
      return assessed.id;
    }

    it.each(["UsageLimited", "NotAuthenticated"] as const)(
      "stops calling after one %s, and still applies saved assessments",
      async (kind) => {
        const assessedId = await seed();
        const { client, create } = failingClient(new DraftClientError(kind, "no"));
        const summary = await rescoreListings({ llmClient: client, log: quiet });
        expect(create).toHaveBeenCalledTimes(1);
        expect(summary).toMatchObject({ llmCalls: 0, llmFailures: 1, llmCacheHits: 1 });
        const l = await prisma.listing.findUniqueOrThrow({ where: { id: assessedId } });
        expect(l.llmAdjustment).toBe(7);
      },
    );

    it("stops after three failed calls in a row", async () => {
      await seed();
      const { client, create } = failingClient(new DraftClientError("Timeout", "slow"));
      await rescoreListings({ llmClient: client, log: quiet });
      expect(create).toHaveBeenCalledTimes(3);
    });

    it("keeps going when an answer is merely unusable, within the call cap", async () => {
      await seed();
      const create = vi.fn(async () => "I'd rather not say.");
      const summary = await rescoreListings({ llmClient: { complete: create }, log: quiet });
      expect(create).toHaveBeenCalledTimes(5);
      expect(summary.llmFailures).toBe(5);

      await rescoreListings({ llmClient: { complete: create }, maxLlmCalls: 2, log: quiet });
      expect(create).toHaveBeenCalledTimes(7);
    });

    it("stops when no answer can be read, ten postings in a row", async () => {
      const hash = (await rescoreListings({ skipLlm: true, log: quiet })).configHash;
      for (let i = 0; i < 12; i += 1) {
        await makeListing({ ruleScore: 60, scoringConfigHash: hash, postingText: `Distinct posting ${i}.` });
      }
      const create = vi.fn(async () => "I'd rather not say.");
      await rescoreListings({ llmClient: { complete: create }, log: quiet });
      expect(create).toHaveBeenCalledTimes(10);
    });
  });

  describe("re-reading what an earlier model or prompt assessed", () => {
    /** Listings in the order stage 2 visits them, each assessed long ago by an older prompt. */
    async function seedStale(adjustments: number[]) {
      const hash = (await rescoreListings({ skipLlm: true, log: quiet })).configHash;
      const ids: string[] = [];
      for (const [i, adjustment] of adjustments.entries()) {
        const postingText = `Posting number ${i}.`;
        const l = await makeListing({ postingText, ruleScore: 80 - i, scoringConfigHash: hash });
        await prisma.llmAssessment.create({
          data: {
            listingId: l.id,
            textHash: sha256(postingText),
            adjustment,
            rationale: "Saved earlier.",
            model: "old-model",
            createdAt: new Date("2026-01-01T00:00:00Z"),
          },
        });
        ids.push(l.id);
      }
      return ids;
    }
    const adjustmentsOf = async (ids: string[]) =>
      Promise.all(ids.map(async (id) => (await prisma.listing.findUniqueOrThrow({ where: { id } })).llmAdjustment));
    const pending = async () => (await prisma.setting.count({ where: { key: "scoring.reread" } })) === 1;

    it("happens only when asked for, and then once", async () => {
      const ids = await seedStale([9, 8]);
      const { client, create } = mockClient(1);

      const ordinary = await rescoreListings({ llmClient: client, log: quiet });
      expect(create).not.toHaveBeenCalled();
      expect(ordinary).toMatchObject({ llmCacheHits: 2, llmReread: 0, llmStale: 2 });
      expect(await adjustmentsOf(ids)).toEqual([9, 8]);

      await requestReread();
      const asked = await rescoreListings({ llmClient: client, log: quiet });
      expect(asked).toMatchObject({ llmCalls: 2, llmReread: 2, llmStale: 0 });
      expect(await adjustmentsOf(ids)).toEqual([1, 1]);
      expect(await pending()).toBe(false);
      const saved = await prisma.llmAssessment.findMany();
      expect(saved).toHaveLength(2);
      for (const s of saved) {
        expect(s.model).not.toBe("old-model");
        expect(s.promptKey).not.toBeNull();
        // The panel shows this as when Claude read the posting.
        expect(Date.now() - s.createdAt.getTime()).toBeLessThan(60_000);
      }

      const after = await rescoreListings({ llmClient: client, log: quiet });
      expect(create).toHaveBeenCalledTimes(2);
      expect(after).toMatchObject({ llmReread: 0, llmStale: 0 });
    });

    it("reads new postings first, stops at the call cap, and carries on in the next run", async () => {
      const ids = await seedStale([9, 8, 7]);
      const hash = (await rescoreListings({ skipLlm: true, log: quiet })).configHash;
      const fresh = await makeListing({ postingText: "Brand new.", ruleScore: 60, scoringConfigHash: hash });
      await requestReread();

      const { client } = mockClient(1);
      const first = await rescoreListings({ llmClient: client, maxLlmCalls: 2, log: quiet });
      expect(first).toMatchObject({ llmCalls: 2, llmReread: 1, llmStale: 2 });
      expect(await adjustmentsOf([fresh.id, ...ids])).toEqual([1, 1, 8, 7]);
      expect(await pending()).toBe(true);

      const second = await rescoreListings({ llmClient: client, log: quiet });
      expect(second).toMatchObject({ llmReread: 2, llmStale: 0 });
      expect(await adjustmentsOf(ids)).toEqual([1, 1, 1]);
      expect(await pending()).toBe(false);
    });

    it("keeps the old scores of what the plan's limit cut off", async () => {
      const ids = await seedStale([9, 8, 7]);
      await requestReread();
      const complete = vi
        .fn(async (): Promise<string> => {
          throw new DraftClientError("UsageLimited", "no");
        })
        .mockImplementationOnce(async () => JSON.stringify({ adjustment: 1, rationale: "Fine." }));
      const cut = await rescoreListings({ llmClient: { complete }, log: quiet });
      expect(complete).toHaveBeenCalledTimes(2);
      expect(cut).toMatchObject({ llmReread: 1, llmFailures: 1, llmStale: 2 });
      expect(await adjustmentsOf(ids)).toEqual([1, 8, 7]);
      expect(await pending()).toBe(true);
    });
  });

  describe("a re-read request that doesn't go to plan", () => {
    /** Two saved assessments from an older prompt, best first. */
    async function seedTwo() {
      const hash = (await rescoreListings({ skipLlm: true, log: quiet })).configHash;
      for (const i of [0, 1]) {
        const l = await makeListing({ postingText: `Old ${i}.`, ruleScore: 80 - i, scoringConfigHash: hash });
        await prisma.llmAssessment.create({
          data: { listingId: l.id, textHash: sha256(`Old ${i}.`), adjustment: 9, rationale: "r", model: "old-model" },
        });
      }
    }
    const request = () => prisma.setting.findUnique({ where: { key: "scoring.reread" } });

    it("ends once every posting has been tried, even if one never gets a usable answer", async () => {
      await seedTwo();
      await requestReread();
      const complete = vi
        .fn(async () => JSON.stringify({ adjustment: 1, rationale: "Fine." }))
        .mockImplementationOnce(async () => "I can't help with that.");
      const summary = await rescoreListings({ llmClient: { complete }, log: quiet });
      expect(summary).toMatchObject({ llmReread: 1, llmFailures: 1, llmStale: 1 });
      expect(await request()).toBeNull();
      const l = await prisma.listing.findFirstOrThrow({ orderBy: { ruleScore: "desc" } });
      expect(l.llmAdjustment).toBe(9);
    });

    it("keeps a newer request made while it was running", async () => {
      await seedTwo();
      await requestReread(new Date("2026-12-26T10:00:00Z"));
      const complete = vi.fn(async () => {
        await requestReread(new Date("2026-12-26T11:00:00Z"));
        return JSON.stringify({ adjustment: 1, rationale: "Fine." });
      });
      await rescoreListings({ llmClient: { complete }, log: quiet });
      expect((await request())?.value).toMatchObject({ requestedAt: "2026-12-26T11:00:00.000Z" });
    });

    it("lapses when the prompt has changed since", async () => {
      await seedTwo();
      await prisma.setting.create({
        data: { key: "scoring.reread", value: { requestedAt: "2026-12-26T10:00:00.000Z", promptKey: "an earlier prompt" } },
      });
      const { client, create } = mockClient(1);
      await rescoreListings({ llmClient: client, log: quiet });
      expect(create).not.toHaveBeenCalled();
    });
  });

  it("puts saved assessments back before making any new call", async () => {
    const { llmMin } = orchestrationSettings(loadScoringConfig().config);
    const hash = (await rescoreListings({ skipLlm: true, log: quiet })).configHash;
    await makeListing({ ruleScore: llmMin + 9, scoringConfigHash: hash, postingText: "New." });
    const saved = await makeListing({ ruleScore: llmMin + 1, scoringConfigHash: hash, postingText: "Saved." });
    await prisma.llmAssessment.create({
      data: { listingId: saved.id, textHash: sha256("Saved."), adjustment: 7, rationale: "r", model: "m" },
    });
    let during: number | null | undefined;
    const complete = async () => {
      during = (await prisma.listing.findUniqueOrThrow({ where: { id: saved.id } })).llmAdjustment;
      return JSON.stringify({ adjustment: 1, rationale: "Fine." });
    };
    await rescoreListings({ llmClient: { complete }, log: quiet });
    expect(during).toBe(7);
  });

  describe("two tracks", () => {
    const strong = { postingText: "Build Go services on Kubernetes and AWS.", sweTier: 1 } as const;

    it("scores each listing by its own track's rules", async () => {
      await makeListing({ title: "Software Engineer, New Grad", company: "A" });
      await makeListing({ title: "Software Engineer, New Grad", company: "B", track: "FULL_TIME" });
      const text = "5+ years of professional experience. $120,000 a year.";
      await makeListing({ title: "Software Engineer", company: "C", track: "FULL_TIME", postingText: text });
      await rescoreListings({ log: quiet, skipLlm: true });
      const rows = await prisma.listing.findMany({ include: { company: true }, orderBy: { company: { name: "asc" } } });
      expect(rows.map((r) => r.disqualifyReasons)).toEqual([
        ["new-grad role"],
        [],
        ["asks for 5+ years of experience"],
      ]);
      expect(rows[2].minYears).toBe(5);
      expect(rows[2].payHourly).toBeCloseTo(120_000 / 2080);
    });

    it("asks Claude each track's own question, and takes them in turn", async () => {
      for (const i of [1, 2, 3]) {
        await makeListing({ ...strong, company: `Full ${i}`, title: "Software Engineer, New Grad", track: "FULL_TIME" });
      }
      await makeListing({ ...strong, company: "Intern Co" });
      const systems: string[] = [];
      const client: LlmClient = {
        complete: async (req) => {
          systems.push(req.system.includes("internship search") ? "internship" : "full-time");
          return JSON.stringify({ adjustment: 5, rationale: "Fits." });
        },
      };
      const summary = await rescoreListings({ log: quiet, llmClient: client, maxLlmCalls: 2 });
      expect(summary.llmCalls).toBe(2);
      // Three full-time roles waiting don't push the one internship out of the cap.
      expect(systems).toEqual(["internship", "full-time"]);

      await rescoreListings({ log: quiet, llmClient: client });
      const keys = await prisma.llmAssessment.groupBy({ by: ["promptKey"], _count: true });
      expect(keys.map((k) => k._count).sort()).toEqual([1, 3]);
    });

    it("limits how many it considers per track, so one can't push the other's saved scores out", async () => {
      vi.stubEnv("LLM_MAX_CANDIDATES_PER_RUN", "1");
      try {
        const scoringConfigHash = (await rescoreListings({ skipLlm: true, log: quiet })).configHash;
        const { llmMin } = loadScoringConfig().configs.INTERNSHIP.thresholds;
        const internship = await makeListing({ company: "Intern Co", ruleScore: llmMin + 1, scoringConfigHash });
        await makeListing({ company: "Full Co", track: "FULL_TIME", ruleScore: 90, scoringConfigHash });
        const { client, create } = mockClient(5);
        await rescoreListings({ llmClient: client, log: quiet });
        expect(create).toHaveBeenCalledTimes(2);
        expect((await prisma.listing.findUniqueOrThrow({ where: { id: internship.id } })).llmAdjustment).toBe(5);
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("re-reads both tracks on one request, and lets it go once both are done", async () => {
      await makeListing({ ...strong, company: "Intern Co" });
      await makeListing({ ...strong, company: "Full Co", title: "Software Engineer, New Grad", track: "FULL_TIME" });
      await rescoreListings({ log: quiet, llmClient: mockClient(5).client });
      await prisma.llmAssessment.updateMany({ data: { promptKey: "an earlier prompt" } });
      await requestReread();
      const again = await rescoreListings({ log: quiet, llmClient: mockClient(-3).client });
      expect(again).toMatchObject({ llmReread: 2, llmStale: 0 });
      expect(await prisma.setting.count()).toBe(0);
    });
  });

  describe("rating companies", () => {
    /** Answers rating questions with `tier`, and everything else with an adjustment of 0. */
    function rater(tier: number) {
      const complete = vi.fn(async (req: { prompt: string }) => {
        const ids = [...req.prompt.matchAll(/^\{"id":(\d+)/gm)].map((m) => Number(m[1]));
        return JSON.stringify(
          ids.length > 0
            ? { ratings: ids.map((id) => ({ id, tier, note: "Because." })) }
            : { adjustment: 0, rationale: "Fine." },
        );
      });
      return { client: { complete } satisfies LlmClient, complete };
    }
    const tierPoints = async (id: string) =>
      ((await prisma.listing.findUniqueOrThrow({ where: { id } })).scoreBreakdown as { companyTier: { points: number } })
        .companyTier.points;

    it("asks once per company, before scoring, and uses the answer in the same run", async () => {
      const a = await makeListing({ company: "Alpha", sweTier: null, postingText: null });
      const b = await makeListing({ company: "Beta", sweTier: null, postingText: null });
      const { client, complete } = rater(1);
      await rescoreListings({ llmClient: client, log: quiet });
      expect(complete).toHaveBeenCalledTimes(1);
      expect(await tierPoints(a.id)).toBe(100);
      expect(await tierPoints(b.id)).toBe(100);
      expect(await prisma.company.findFirstOrThrow({ where: { name: "Alpha" } })).toMatchObject({
        sweTier: 1,
        sweTierNote: "Because.",
      });

      await rescoreListings({ llmClient: client, log: quiet });
      expect(complete).toHaveBeenCalledTimes(1);
    });

    it("leaves alone companies with a manual tier, and those with nothing open", async () => {
      const manual = await makeListing({ company: "Manual", sweTier: null, postingText: null });
      await prisma.company.update({ where: { id: manual.companyId }, data: { tierOverride: 2 } });
      await makeListing({ company: "Gone", sweTier: null, postingText: null, likelyClosed: true });
      const { client, complete } = rater(1);
      await rescoreListings({ llmClient: client, log: quiet });
      expect(complete).not.toHaveBeenCalled();
      expect(await tierPoints(manual.id)).toBe(75);
    });

    it("keeps the default tier when the answer is unusable, and asks again next time", async () => {
      const l = await makeListing({ company: "Alpha", sweTier: null, postingText: null });
      await rescoreListings({ llmClient: { complete: async () => "No." }, log: quiet });
      expect(await tierPoints(l.id)).toBe(50);
      await rescoreListings({ llmClient: rater(1).client, log: quiet });
      expect(await tierPoints(l.id)).toBe(100);
    });

    it("rates everyone again on a re-read, and never without Claude", async () => {
      const l = await makeListing({ company: "Alpha", sweTier: 4, postingText: null });
      await prisma.company.updateMany({ data: { sweTierKey: "an earlier prompt" } });
      const { client, complete } = rater(2);
      await rescoreListings({ llmClient: client, skipLlm: true, log: quiet });
      expect(complete).not.toHaveBeenCalled();
      expect(await tierPoints(l.id)).toBe(30);
      await requestReread();
      await rescoreListings({ llmClient: client, log: quiet });
      expect(await tierPoints(l.id)).toBe(75);
    });
  });

  describe("assessOneListing — the detail panel's button", () => {
    it("assesses a listing whatever its score, caches it, and the cycle keeps it", async () => {
      // No pre-set score: assessOneListing runs stage 1 itself.
      const listing = await makeListing({ title: "Office Assistant Intern", postingText: "Answer phones." });
      const { client, create } = mockClient(-4);

      const first = await assessOneListing(listing.id, { llmClient: client, log: quiet });
      expect(first).toMatchObject({ ok: true, cached: false, adjustment: -4 });
      expect(create).toHaveBeenCalledTimes(1);
      const after = await prisma.listing.findUniqueOrThrow({ where: { id: listing.id } });
      expect(after.llmAdjustment).toBe(-4);
      expect(after.finalScore).toBe(Math.max(0, after.ruleScore! - 4));
      expect(after.rank).not.toBeNull();

      // Again: the same text is never billed twice.
      const second = await assessOneListing(listing.id, { llmClient: client, log: quiet });
      expect(second).toMatchObject({ ok: true, cached: true, adjustment: -4 });
      expect(create).toHaveBeenCalledTimes(1);

      // A full rescore resets finalScore in stage 1; stage 2 must put it back.
      await rescoreListings({ force: true, llmClient: client, log: quiet });
      const kept = await prisma.listing.findUniqueOrThrow({ where: { id: listing.id } });
      expect(kept.llmAdjustment).toBe(-4);
      expect(create).toHaveBeenCalledTimes(1);
    });

    it("refuses without posting text, for a disqualified listing, and without a token", async () => {
      const { client, create } = mockClient(5);
      const noText = await makeListing({ postingText: null });
      expect(await assessOneListing(noText.id, { llmClient: client, log: quiet })).toMatchObject({
        ok: false,
        reason: "no_text",
      });

      const closed = await makeListing({ likelyClosed: true });
      expect(await assessOneListing(closed.id, { llmClient: client, log: quiet })).toMatchObject({
        ok: false,
        reason: "disqualified",
      });
      expect(create).not.toHaveBeenCalled();

      const fine = await makeListing();
      const saved = process.env.CLAUDE_CODE_OAUTH_TOKEN;
      delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      try {
        expect(await assessOneListing(fine.id, { log: quiet })).toMatchObject({ ok: false, reason: "not_connected" });
      } finally {
        if (saved !== undefined) process.env.CLAUDE_CODE_OAUTH_TOKEN = saved;
      }

      expect(await assessOneListing("missing-id", { llmClient: client, log: quiet })).toMatchObject({
        ok: false,
        reason: "not_found",
      });
    });
  });
});
