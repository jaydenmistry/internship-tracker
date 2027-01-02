import { prisma } from "@/lib/db";
import { qualifiedTable } from "@/lib/sql";
import type { Prisma } from "@/generated/prisma/client";
import { rateNewCompanies } from "@/lib/scoring/company";
import {
  candidateLines,
  loadPrivateCandidate,
  loadScoringConfig,
  type PrivateCandidate,
  type ScoringConfig,
} from "@/lib/scoring/config";
import { scoreListing, SCORING_ENGINE_VERSION, type ScoringInput } from "@/lib/scoring/engine";
import { postingTerms } from "@/lib/ingestion/terms";
import { assessmentKey, assessPosting, createScoringClient, type AssessOptions, type LlmClient } from "@/lib/scoring/llm";
import { DraftClientError, isAccountProblem } from "@/lib/claude/draftClient";
import { withDraftSlot } from "@/lib/claude/slots";
import { DEFAULT_TRACK, takingTurns, TRACK_LABELS, TRACKS, type Track } from "@/lib/tracks";

/**
 * Persistence + orchestration around the pure scoring engine.
 *
 * Stage 1 runs over every listing whose stored scoringConfigHash differs from
 * the current config hash (so editing config/scoring.json triggers a rescore
 * with no restart and no redeploy). Stage 2 calls Claude only for
 * listings that clear the llmMin threshold AND have posting text, and only on
 * a cache miss keyed by (listingId, posting-text hash) — or for one listing
 * on request (assessOneListing), or to replace assessments made by an earlier
 * model or prompt, on request too (requestReread). Before either stage, Claude
 * rates companies it hasn't seen (lib/scoring/company.ts).
 *
 * Internships and full-time roles go through together, each with its own
 * settings and prompt, and are ranked apart.
 */

/** The orchestration knobs the engine's config exposes — one place to adapt. */
export interface OrchestrationSettings {
  detailFetchMin: number;
  llmMin: number;
  llmEnabled: boolean;
  /** Passed straight to assessPosting, so config edits reach the call. */
  llmOptions: Required<AssessOptions>;
}

const NOTHING_PRIVATE: PrivateCandidate = { both: [], INTERNSHIP: [], FULL_TIME: [] };

export function orchestrationSettings(
  config: ScoringConfig,
  privateCandidate: PrivateCandidate = NOTHING_PRIVATE,
  track: Track = DEFAULT_TRACK,
): OrchestrationSettings {
  return {
    detailFetchMin: config.thresholds.detailFetchMin,
    llmMin: config.thresholds.llmMin,
    llmEnabled: config.llm.enabled,
    llmOptions: {
      track,
      model: config.llm.model,
      effort: config.llm.effort,
      candidate: candidateLines(config.llm.candidate, privateCandidate, track),
      maxAdjustment: config.llm.maxAdjustment,
      maxPostingTextChars: config.llm.maxPostingTextChars,
      maxRationaleChars: config.llm.maxRationaleChars,
      maxTokens: config.llm.maxTokens,
    },
  };
}

/** Every track's settings, from one loaded config. */
export type TrackSettings = Record<Track, OrchestrationSettings>;

export function trackSettings(
  configs: Record<Track, ScoringConfig>,
  privateCandidate: PrivateCandidate = NOTHING_PRIVATE,
): TrackSettings {
  return {
    INTERNSHIP: orchestrationSettings(configs.INTERNSHIP, privateCandidate, "INTERNSHIP"),
    FULL_TIME: orchestrationSettings(configs.FULL_TIME, privateCandidate, "FULL_TIME"),
  };
}

export interface RescoreOptions {
  now?: Date;
  log?: (message: string) => void;
  /** Rescore every listing regardless of stored config hash. */
  force?: boolean;
  /** Skip stage 2 entirely (the provisional pass before detail fetching). */
  skipLlm?: boolean;
  /** Injected for tests; defaults to the real client when stage 2 runs. */
  llmClient?: LlmClient;
  batchSize?: number;
  /** Hard cap on Claude calls per run. */
  maxLlmCalls?: number;
  /**
   * Recompute ranks at the end (default true). The provisional pass of
   * a cycle sets this false: ranking half-scored listings would report movement
   * that the final pass immediately undoes.
   */
  updateRanks?: boolean;
}

export interface RescoreSummary {
  configHash: string;
  scored: number;
  disqualified: number;
  /** Rows whose scoring threw; skipped so one bad listing can't abort a run. */
  failed: number;
  /** Listings whose rank changed in this run. */
  ranked: number;
  llmCacheHits: number;
  llmCalls: number;
  llmFailures: number;
  /** Calls that replaced an assessment made by an earlier model or prompt; included in llmCalls. */
  llmReread: number;
  /** Assessments made by an earlier model or prompt and still in use. */
  llmStale: number;
}

/**
 * Rescore anything not scored within this window even when the config is
 * unchanged: `freshness` decays with time and `deadlineUrgency` opens and
 * closes, so a purely hash-gated pass would freeze both at first-score time.
 * Under the daily cron this means one full pure-CPU pass per day.
 */
const DEFAULT_RESCORE_MAX_AGE_HOURS = 20;

export function positiveNumberFromEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const parsed = Number(raw);
  // A typo must never silently remove a spend cap (NaN >= n is always false)
  // nor silently disable a stage (0).
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

const LISTING_SELECT = {
  id: true,
  track: true,
  title: true,
  category: true,
  postingText: true,
  postingTextHash: true,
  locations: true,
  countries: true,
  remote: true,
  degrees: true,
  sponsorship: true,
  salary: true,
  postedAt: true,
  deadline: true,
  likelyClosed: true,
  terms: true,
  company: { select: { name: true, faangPlus: true, tierOverride: true, sweTier: true, sweTierNote: true } },
} as const;

type ListingRow = {
  id: string;
  track: Track;
  title: string;
  category: string | null;
  postingText: string | null;
  postingTextHash: string | null;
  locations: string[];
  countries: string[];
  remote: boolean;
  degrees: string[];
  sponsorship: string | null;
  salary: string | null;
  postedAt: Date | null;
  deadline: Date | null;
  likelyClosed: boolean;
  terms: string[];
  company: ScoringInput["company"];
};

function toScoringInput(row: ListingRow): ScoringInput {
  return {
    title: row.title,
    category: row.category,
    postingText: row.postingText,
    locations: row.locations,
    countries: row.countries,
    remote: row.remote,
    degrees: row.degrees,
    sponsorship: row.sponsorship,
    salary: row.salary,
    postedAt: row.postedAt,
    deadline: row.deadline,
    likelyClosed: row.likelyClosed,
    terms: row.terms,
    company: row.company,
  };
}

const clampScore = (n: number) => Math.max(0, Math.min(100, Math.round(n)));

/**
 * Small transactions, not one big one. Each score write carries a JSON
 * breakdown, and a 200-row transaction ran past Prisma's 5s transaction limit
 * (P2028) — throwing out of the whole pass. Raising the timeout instead would
 * hold row locks open long enough to stall the user's own writes (saving or
 * dismissing a listing mid-rescore), so chunks stay short.
 */
const WRITE_CHUNK = 50;

async function writeScores(
  writes: Array<{ id: string; disqualified: boolean; data: Prisma.ListingUpdateInput }>,
  log: (m: string) => void,
): Promise<{ ok: number; failed: number; disqualified: number }> {
  let ok = 0;
  let failed = 0;
  let disqualified = 0;
  for (let i = 0; i < writes.length; i += WRITE_CHUNK) {
    const chunk = writes.slice(i, i + WRITE_CHUNK);
    try {
      await prisma.$transaction(
        chunk.map((w) => prisma.listing.update({ where: { id: w.id }, data: w.data })),
        { timeout: 20_000 },
      );
      ok += chunk.length;
      disqualified += chunk.filter((w) => w.disqualified).length;
    } catch (err) {
      // Scores are independent per listing, so fall back row by row: one bad
      // row or one slow moment must not cost the other 49. A row that still
      // fails keeps its stale hash and is picked up by the next pass.
      log(`[scoring] stage 1 chunk write failed, retrying row by row: ${String(err).slice(0, 160)}`);
      for (const w of chunk) {
        try {
          await prisma.listing.update({ where: { id: w.id }, data: w.data });
          ok += 1;
          if (w.disqualified) disqualified += 1;
        } catch (rowErr) {
          failed += 1;
          log(`[scoring] stage 1 write failed for ${w.id}: ${String(rowErr).slice(0, 160)}`);
        }
      }
    }
  }
  return { ok, failed, disqualified };
}

/** The columns a stage-1 score writes. */
function stageOneData(
  result: ReturnType<typeof scoreListing>,
  configHash: string,
  now: Date,
): Prisma.ListingUpdateInput {
  return {
    ruleScore: result.ruleScore,
    gateScore: result.gateScore,
    // finalScore is provisional here; stage 2 may adjust it.
    finalScore: result.ruleScore,
    llmAdjustment: null,
    scoreBreakdown: result.breakdown,
    payHourly: result.payHourly,
    minYears: result.minYears,
    disqualified: result.disqualified,
    disqualifyReasons: result.disqualifyReasons,
    scoredAt: now,
    scoringConfigHash: configHash,
  };
}

/** The engine version folded into the config hash — see rescoreListings. */
function currentConfigHash(configHash: string): string {
  return `v${SCORING_ENGINE_VERSION}-${configHash}`;
}

/** Stage 1: deterministic scoring for every listing that needs it. */
async function runStageOne(
  configs: Record<Track, ScoringConfig>,
  configHash: string,
  now: Date,
  batchSize: number,
  force: boolean,
  log: (m: string) => void,
): Promise<{ scored: number; disqualified: number; failed: number }> {
  const staleBefore = new Date(
    now.getTime() -
      positiveNumberFromEnv("RESCORE_MAX_AGE_HOURS", DEFAULT_RESCORE_MAX_AGE_HOURS) *
        60 *
        60 *
        1000,
  );
  const where = force
    ? {}
    : {
        OR: [
          { scoringConfigHash: null },
          { NOT: { scoringConfigHash: configHash } },
          // Time-dependent components (freshness, deadlineUrgency) go stale
          // even when nothing about the listing or the config changed.
          { scoredAt: null },
          { scoredAt: { lt: staleBefore } },
        ],
      };

  let cursor: string | undefined;
  let scored = 0;
  let disqualified = 0;
  let failed = 0;

  for (;;) {
    // An explicit `id > cursor` range, NOT Prisma's `cursor` option: these
    // writes remove rows from `where`, and a cursor row that no longer matches
    // the filter cannot be positioned, which silently skips rows.
    const batch: ListingRow[] = await prisma.listing.findMany({
      where: cursor ? { AND: [where, { id: { gt: cursor } }] } : where,
      select: LISTING_SELECT,
      orderBy: { id: "asc" },
      take: batchSize,
    });
    if (batch.length === 0) break;

    cursor = batch[batch.length - 1].id;

    const writes: Array<{ id: string; disqualified: boolean; data: Prisma.ListingUpdateInput }> = [];
    for (const row of batch) {
      let result;
      try {
        result = scoreListing(toScoringInput(row), configs[row.track], now);
      } catch (err) {
        // One pathological listing must not abort the whole pass.
        failed += 1;
        log(`[scoring] stage 1 failed for ${row.id}: ${String(err)}`);
        continue;
      }
      writes.push({ id: row.id, disqualified: result.disqualified, data: stageOneData(result, configHash, now) });
    }

    const written = await writeScores(writes, log);
    scored += written.ok;
    failed += written.failed;
    disqualified += written.disqualified;
    log(`[scoring] stage 1: ${scored} listings scored`);
  }

  return { scored, disqualified, failed };
}

type StageTwoListing = {
  id: string;
  track: Track;
  title: string;
  terms: string[];
  postingTextHash: string | null;
  ruleScore: number | null;
  llmAdjustment: number | null;
  company: { name: string };
};

const STAGE_TWO_SELECT = {
  id: true,
  track: true,
  title: true,
  terms: true,
  postingTextHash: true,
  ruleScore: true,
  llmAdjustment: true,
  company: { select: { name: true } },
} as const;

/**
 * One Claude call for a listing's current posting text, saved against
 * that text's hash. Throws when the call fails (the caller keeps the stage-1
 * score); a failed cache write is only logged — the call is already spent.
 */
async function assessAndCache(
  listing: StageTwoListing,
  postingText: string,
  client: LlmClient,
  settings: OrchestrationSettings,
  now: Date,
  log: (m: string) => void,
): Promise<{ adjustment: number; rationale: string; model: string }> {
  const textHash = listing.postingTextHash!;
  const assessment = await assessPosting(
    {
      company: listing.company.name,
      title: listing.title,
      terms: postingTerms(listing),
      postingText,
      ruleScore: listing.ruleScore!,
    },
    client,
    settings.llmOptions,
  );
  // createdAt too: the panel shows it as when Claude read the posting.
  const saved = { ...assessment, promptKey: assessmentKey(settings.llmOptions), createdAt: now };
  try {
    // Upsert, not create: a re-read replaces an earlier answer, and a
    // concurrent run may have inserted the same (listing, text) pair.
    await prisma.llmAssessment.upsert({
      where: { listingId_textHash: { listingId: listing.id, textHash } },
      create: { listingId: listing.id, textHash, ...saved },
      update: saved,
    });
  } catch (err) {
    log(`[scoring] stage 2 cache write failed for ${listing.id}: ${String(err)}`);
  }
  return assessment;
}

async function applyAdjustment(listing: StageTwoListing, adjustment: number, now: Date): Promise<number> {
  const finalScore = clampScore((listing.ruleScore ?? 0) + adjustment);
  await prisma.listing.update({
    where: { id: listing.id },
    data: {
      llmAdjustment: adjustment,
      finalScore,
      // Only a real change moves scoredAt, so it stays meaningful.
      ...(listing.llmAdjustment === adjustment ? {} : { scoredAt: now }),
    },
  });
  return finalScore;
}

/** Calls that fail one after another before stage 2 gives up for the run. */
const MAX_FAILED_IN_A_ROW = 3;
/** The same for answers that can't be read: one is the posting's fault, this many are the prompt's or the model's. */
const MAX_UNUSABLE_IN_A_ROW = 10;

/** `Setting.key` that is present while a re-read is under way. */
const REREAD_KEY = "scoring.reread";

/**
 * Ask for every assessment made by an earlier model or prompt to be replaced.
 * Nothing does this by itself: it costs a call per posting, on the user's plan.
 * Remembered in the database, so runs that stop at the call cap or the plan's
 * limit carry on in the next one. The request is for the prompts as they are
 * now: editing either again cancels what's left, and needs a new request.
 */
export async function requestReread(now: Date = new Date()): Promise<void> {
  const { configs } = loadScoringConfig();
  const promptKey = rereadKey(trackSettings(configs, loadPrivateCandidate()));
  const value = { requestedAt: now.toISOString(), promptKey };
  await prisma.setting.upsert({ where: { key: REREAD_KEY }, create: { key: REREAD_KEY, value }, update: { value } });
}

/** Both tracks' questions in one key. */
function rereadKey(settings: TrackSettings): string {
  return TRACKS.map((track) => assessmentKey(settings[track].llmOptions)).join("+");
}

/** The request that applies to these prompts, if there is one. */
async function pendingReread(promptKey: string): Promise<{ requestedAt: string } | null> {
  const row = await prisma.setting.findUnique({ where: { key: REREAD_KEY } });
  const request = row?.value as { requestedAt?: unknown; promptKey?: unknown } | null | undefined;
  if (request?.promptKey !== promptKey || typeof request.requestedAt !== "string") return null;
  return { requestedAt: request.requestedAt };
}

type StageTwoSummary = Pick<
  RescoreSummary,
  "llmCacheHits" | "llmCalls" | "llmFailures" | "llmReread" | "llmStale"
> & {
  /** Every out-of-date assessment was tried; false when the cap or the plan cut the re-read short. */
  rereadFinished: boolean;
};

/**
 * Stage 2: the Claude adjustment. New calls go only to listings that clear
 * llmMin and have posting text; a listing that already has an assessment of
 * its current text gets it re-applied whatever its score — stage 1 resets
 * finalScore on every pass, and an assessment run by hand on a lower scorer
 * must not quietly vanish the next morning.
 *
 * Saved assessments go back on first, so a long run never leaves a posting on
 * its bare rule score. Then new postings, then a re-read with whatever calls are
 * left, each best postings first, internships and full-time roles in turn: a
 * thousand new roles on one side mustn't keep the other's waiting. An old
 * assessment stays in use until its replacement lands, and for good if Claude
 * never gives a usable one.
 *
 * When Claude itself is unavailable (plan limit, bad token, no network) new
 * calls stop for the rest of the run: each one starts a Claude Code process
 * and may wait out its timeout. Saved assessments are still applied, and the
 * listings left over are picked up by the next run.
 */
async function runStageTwo(
  settings: TrackSettings,
  now: Date,
  client: LlmClient | undefined,
  limits: { maxCalls: number; maxCandidates: number; reread: boolean },
  log: (m: string) => void,
): Promise<StageTwoSummary> {
  let llmCacheHits = 0;
  let llmCalls = 0;
  let llmFailures = 0;
  let llmReread = 0;
  /** Unset once new calls are pointless for the rest of this run. */
  let caller = client;
  let failedInARow = 0;
  let unusableInARow = 0;
  // Failed calls count: each one still started a process, and most used the plan.
  const canCall = () => caller !== undefined && llmCalls + llmFailures < limits.maxCalls;

  /** One call, when there are any left; null when there was none or it failed. */
  async function assess(listing: StageTwoListing): Promise<number | null> {
    if (!caller || !canCall()) return null;
    const row = await prisma.listing.findUnique({
      where: { id: listing.id },
      select: { postingText: true },
    });
    if (!row?.postingText) return null;
    try {
      // Counted against the cap whenever the call returned: assessAndCache
      // swallows a failed cache write, so a call can't slip past it.
      const { adjustment } = await assessAndCache(
        listing,
        row.postingText,
        caller,
        settings[listing.track],
        new Date(),
        log,
      );
      llmCalls += 1;
      failedInARow = 0;
      unusableInARow = 0;
      if (llmCalls % 100 === 0) log(`[scoring] stage 2: ${llmCalls} postings read so far`);
      return adjustment;
    } catch (err) {
      // A failed assessment leaves the score as it was.
      llmFailures += 1;
      log(`[scoring] stage 2 failed for ${listing.id}: ${String(err)}`);
      // An unusable answer is about this posting, unless they keep coming. A
      // call that didn't go through is about Claude, and the next listing
      // would hit it too.
      if (err instanceof DraftClientError) failedInARow += 1;
      else {
        failedInARow = 0;
        unusableInARow += 1;
      }
      if (isAccountProblem(err) || failedInARow >= MAX_FAILED_IN_A_ROW || unusableInARow >= MAX_UNUSABLE_IN_A_ROW) {
        caller = undefined;
        log("[scoring] stage 2 stopped calling Claude for this run; the rest wait for the next one");
      }
      return null;
    }
  }

  async function apply(listing: StageTwoListing, adjustment: number): Promise<void> {
    try {
      await applyAdjustment(listing, adjustment, now);
    } catch (err) {
      log(`[scoring] stage 2 apply failed for ${listing.id}: ${String(err)}`);
    }
  }

  // postingText (up to 20KB/row) is deliberately NOT selected here: most
  // candidates are cache hits and never need it. It's fetched per cache miss.
  // The limit is per track: a shared one would drop the lower-scored
  // internships as full-time roles come in, and with them the adjustments
  // stage 1 has just cleared.
  const candidates: StageTwoListing[] = [];
  for (const track of TRACKS) {
    const found = await prisma.listing.findMany({
      where: {
        track,
        disqualified: false,
        dismissed: false,
        likelyClosed: false,
        OR: [{ ruleScore: { gte: settings[track].llmMin } }, { assessments: { some: {} } }],
        // Stage 2 never runs without posting text — a title alone says too
        // little to spend a call on.
        postingText: { not: null },
        postingTextHash: { not: null },
      },
      select: STAGE_TWO_SELECT,
      orderBy: { ruleScore: "desc" },
      take: limits.maxCandidates,
    });
    if (found.length === limits.maxCandidates) {
      log(`[scoring] stage 2 looked at the best ${found.length} ${TRACK_LABELS[track].toLowerCase()} only (LLM_MAX_CANDIDATES_PER_RUN)`);
    }
    candidates.push(...found);
  }

  const keys = Object.fromEntries(TRACKS.map((track) => [track, assessmentKey(settings[track].llmOptions)]));
  const unread: StageTwoListing[] = [];
  const stale: StageTwoListing[] = [];
  for (const listing of candidates) {
    const cached = await prisma.llmAssessment.findUnique({
      where: { listingId_textHash: { listingId: listing.id, textHash: listing.postingTextHash! } },
    });
    if (cached) {
      llmCacheHits += 1;
      if (cached.promptKey !== keys[listing.track]) stale.push(listing);
      await apply(listing, cached.adjustment);
    } else if ((listing.ruleScore ?? 0) >= settings[listing.track].llmMin) {
      unread.push(listing);
    }
  }

  for (const listing of takingTurns(unread)) {
    if (!canCall()) break;
    const adjustment = await assess(listing);
    if (adjustment !== null) await apply(listing, adjustment);
  }

  let tried = 0;
  if (limits.reread) {
    for (const listing of takingTurns(stale)) {
      if (!canCall()) break;
      const adjustment = await assess(listing);
      // The call that ends the run (a plan limit, say) didn't try this posting.
      if (caller) tried += 1;
      if (adjustment === null) continue;
      llmReread += 1;
      await apply(listing, adjustment);
    }
  }

  return {
    llmCacheHits,
    llmCalls,
    llmFailures,
    llmReread,
    llmStale: stale.length - llmReread,
    rereadFinished: tried === stale.length,
  };
}

export type AssessOneResult =
  | { ok: true; cached: boolean; adjustment: number; ruleScore: number; finalScore: number }
  | {
      ok: false;
      reason: "not_found" | "disabled" | "disqualified" | "no_text" | "not_connected" | "failed";
      message: string;
    };

/**
 * Run the Claude pass on ONE listing now, whatever its score — the detail
 * panel's "Run Claude assessment". Same path as the cycle: stage 1 first (so
 * the adjustment lands on a current rule score), the saved assessment if this
 * exact text already has one, otherwise one call, cached against the text
 * hash so the cycle re-applies it from then on. Ranks are recomputed after.
 */
export async function assessOneListing(
  listingId: string,
  opts: { now?: Date; llmClient?: LlmClient; log?: (m: string) => void } = {},
): Promise<AssessOneResult> {
  const now = opts.now ?? new Date();
  const log = opts.log ?? ((m: string) => console.log(m));
  const { configs, hash } = loadScoringConfig();
  const row = await prisma.listing.findUnique({
    where: { id: listingId },
    select: { ...LISTING_SELECT, llmAdjustment: true },
  });
  if (!row) return { ok: false, reason: "not_found", message: "That listing no longer exists." };

  const settings = trackSettings(configs, loadPrivateCandidate())[row.track];
  if (!settings.llmEnabled) {
    return { ok: false, reason: "disabled", message: "The Claude pass is turned off (llm.enabled in config/scoring.json)." };
  }

  const scored = scoreListing(toScoringInput(row), configs[row.track], now);
  await prisma.listing.update({
    where: { id: row.id },
    data: stageOneData(scored, currentConfigHash(hash), now),
  });
  if (scored.disqualified) {
    return {
      ok: false,
      reason: "disqualified",
      message: `It's disqualified (${scored.disqualifyReasons.join("; ")}), so its score is 0 whatever Claude says.`,
    };
  }
  if (!row.postingText || !row.postingTextHash) {
    return {
      ok: false,
      reason: "no_text",
      message: "There's no posting text to read, and Claude never judges a role from its title alone.",
    };
  }

  // Stage 1 just reset the adjustment; the listing as it now stands.
  const listing: StageTwoListing = { ...row, ruleScore: scored.ruleScore, llmAdjustment: null };
  const cached = await prisma.llmAssessment.findUnique({
    where: { listingId_textHash: { listingId: row.id, textHash: row.postingTextHash } },
  });

  let adjustment: number;
  if (cached) {
    adjustment = cached.adjustment;
  } else {
    let client = opts.llmClient;
    if (!client) {
      try {
        client = createScoringClient();
      } catch {
        return {
          ok: false,
          reason: "not_connected",
          message:
            "Claude isn't connected. Add TRACKER_CLAUDE_CODE_OAUTH_TOKEN (from `claude setup-token`) to the server's .env and recreate the app container.",
        };
      }
    }
    const { postingText } = row;
    const caller = client;
    try {
      const assessment = await withDraftSlot(
        () => assessAndCache(listing, postingText, caller, settings, now, log),
        () => new Error("two Claude requests are already running, so try again in a moment."),
      );
      adjustment = assessment.adjustment;
    } catch (err) {
      log(`[scoring] manual stage 2 failed for ${row.id}: ${String(err)}`);
      const detail = err instanceof Error ? err.message : String(err);
      return { ok: false, reason: "failed", message: `Claude couldn't assess it: ${detail.slice(0, 200)}` };
    }
  }

  const finalScore = await applyAdjustment(listing, adjustment, now);
  await recomputeRanks(now);
  return { ok: true, cached: cached !== null, adjustment, ruleScore: scored.ruleScore, finalScore };
}

export async function rescoreListings(opts: RescoreOptions = {}): Promise<RescoreSummary> {
  const now = opts.now ?? new Date();
  const log = opts.log ?? ((m: string) => console.log(m));
  const batchSize = opts.batchSize ?? 200;
  const maxCalls = opts.maxLlmCalls ?? positiveNumberFromEnv("LLM_MAX_CALLS_PER_RUN", 200);
  const maxCandidates = positiveNumberFromEnv("LLM_MAX_CANDIDATES_PER_RUN", 5000);

  // Read + hash the config on every run: editing weights needs no restart.
  // The engine version is folded in so a scoring-logic change also invalidates
  // stored scores — the config hash alone would not notice a code deploy.
  const { configs, hash: configHash } = loadScoringConfig();
  const hash = currentConfigHash(configHash);
  const settings = trackSettings(configs, loadPrivateCandidate());
  log(`[scoring] config hash ${hash.slice(0, 15)}`);

  // One switch for both: it's about the plan, not about either search.
  const useLlm = !opts.skipLlm && settings.INTERNSHIP.llmEnabled;
  const reread = useLlm ? await pendingReread(rereadKey(settings)) : null;
  let client = useLlm ? opts.llmClient : undefined;
  if (useLlm && !client) {
    try {
      client = createScoringClient();
    } catch (err) {
      // No token configured: cached assessments still apply, no new calls.
      log(`[scoring] stage 2 client unavailable (${String(err)}); using cache only`);
    }
  }

  // Before stage 1, which turns the ratings into points.
  if (client) await rateNewCompanies({ client, llm: settings.INTERNSHIP.llmOptions, log, redo: reread !== null });

  const stageOne = await runStageOne(configs, hash, now, batchSize, opts.force ?? false, log);

  let stageTwo: Omit<StageTwoSummary, "rereadFinished"> = {
    llmCacheHits: 0,
    llmCalls: 0,
    llmFailures: 0,
    llmReread: 0,
    llmStale: 0,
  };
  if (useLlm) {
    const { rereadFinished, ...summary } = await runStageTwo(
      settings,
      now,
      client,
      { maxCalls, maxCandidates, reread: reread !== null },
      log,
    );
    stageTwo = summary;
    if (reread) {
      log(`[scoring] re-read: ${summary.llmReread} postings this run, ${summary.llmStale} not replaced`);
      // Only the request this run answered: a newer one is for the next run.
      if (rereadFinished) {
        await prisma.setting.deleteMany({
          where: { key: REREAD_KEY, value: { path: ["requestedAt"], equals: reread.requestedAt } },
        });
      }
    }
  }

  // Ranks are assigned last, once scores have settled. The provisional pass in
  // a cycle passes updateRanks:false so half-scored listings never publish a
  // rank — otherwise every cycle would report spurious movement.
  let ranked = 0;
  if (opts.updateRanks ?? true) {
    ranked = await recomputeRanks(now);
    log(`[scoring] ranks: ${ranked} listing(s) moved`);
  }

  return {
    configHash: hash,
    scored: stageOne.scored,
    disqualified: stageOne.disqualified,
    failed: stageOne.failed,
    ranked,
    ...stageTwo,
  };
}

/** `"<schema>"."Listing"` for raw SQL — see lib/sql.ts for why it must be qualified. */
export function qualifiedListingTable(): string {
  return qualifiedTable("Listing");
}

/**
 * Assigns each non-disqualified listing its position by score within its track,
 * so every reader agrees on rank instead of deriving it from whatever order
 * they loaded.
 *
 * The first two statements only touch rows whose rank actually changes (`IS
 * DISTINCT FROM`), which is what keeps `previousRank`/`rankChangedAt`
 * meaningful: a listing that holds its position across runs keeps the history
 * of its last real move.
 *
 * They also stamp `scoreMoved`, recording whether the listing's OWN score
 * changed in the run that moved it. Nearly every rank move is a cascade — a
 * listing sitting still while others cross it — and on a 2,900-row catalog that
 * was ~88% of ranked rows, so an arrow drawn on every move told the reader
 * nothing. Because it is written in the same statement as `previousRank`, it
 * stays paired with the move it describes for as long as that move is on
 * display.
 *
 * The third statement then rolls `previousScore` forward to the current score,
 * so the next run compares against this one. It must run LAST: the first two
 * read the value it overwrites.
 *
 * Returns how many listings moved.
 */
export async function recomputeRanks(now: Date): Promise<number> {
  const table = qualifiedListingTable();

  // Ordering mirrors the table's default sort so rank 1 is the top row.
  const moved = await prisma.$executeRawUnsafe(
    `WITH ranked AS (
       SELECT id, row_number() OVER (
         PARTITION BY "track"
         ORDER BY "finalScore" DESC NULLS LAST, "firstSeen" DESC, id ASC
       ) AS rn
       FROM ${table}
       WHERE NOT disqualified
     )
     UPDATE ${table} l
     SET "previousRank" = l."rank",
         "rank" = r.rn,
         "rankChangedAt" = $1,
         "scoreMoved" = (l."finalScore" IS DISTINCT FROM l."previousScore")
     FROM ranked r
     WHERE l.id = r.id AND l."rank" IS DISTINCT FROM r.rn`,
    now,
  );

  // A disqualified listing has no meaningful position, but keeps where it was
  // so the detail panel can say what it fell from.
  const cleared = await prisma.$executeRawUnsafe(
    `UPDATE ${table}
     SET "previousRank" = "rank",
         "rank" = NULL,
         "rankChangedAt" = $1,
         "scoreMoved" = ("finalScore" IS DISTINCT FROM "previousScore")
     WHERE disqualified AND "rank" IS NOT NULL`,
    now,
  );

  // Roll the baseline forward for EVERY listing, moved or not: a listing whose
  // score drifts without changing position still has to compare against this
  // run next time, or the next real move would be attributed to a stale score.
  await prisma.$executeRawUnsafe(
    `UPDATE ${table}
     SET "previousScore" = "finalScore"
     WHERE "previousScore" IS DISTINCT FROM "finalScore"`,
  );

  return moved + cleared;
}
