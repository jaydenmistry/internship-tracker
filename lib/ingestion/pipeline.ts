import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { prisma } from "@/lib/db";
import { adapters } from "@/lib/ingestion/adapters";
import type {
  FetchContext,
  NormalizedListing,
  SourceAdapter,
} from "@/lib/ingestion/adapters/types";
import {
  buildDedupKey,
  canonicalizeUrl,
  extractRequisitionId,
  isJobrightUrl,
  locationBucket,
  normalizeCompany,
  normalizeTitle,
  withoutZeroBytes,
} from "@/lib/ingestion/normalize";
import { GONE_AFTER_DAYS, recheckPostings } from "@/lib/ingestion/recheck";
import { boardFromUrl, boardKey } from "@/lib/ingestion/boards/feeds";
import { deriveCountries } from "@/lib/ingestion/countries";
import { decideMerge, type MergeCandidate } from "@/lib/ingestion/dedupe";
import { fetchDetail, type DetailContext, type DetailResult } from "@/lib/ingestion/detail";
import { siteOf } from "@/lib/ingestion/detail/net";
import { isWantedTerm } from "@/lib/ingestion/terms";
import type { IngestRun, Listing } from "@/generated/prisma/client";

const DEFAULT_USER_AGENT = () =>
  `internship-tracker/0.1 (self-hosted personal tracker; contact: ${
    process.env.USER_AGENT_CONTACT ?? "unset"
  })`;

export interface PipelineOptions {
  now?: Date;
  fetchImpl?: typeof globalThis.fetch;
  log?: (message: string) => void;
  /** Restrict to specific adapter ids (default: all registered). */
  sources?: string[];
  /** Replace the registry entirely (integration tests use fake adapters). */
  adapterOverride?: SourceAdapter[];
  /** Skip the stage-3 posting-detail fetch (used by tests / partial runs). */
  skipDetail?: boolean;
  /**
   * Which listings deserve a stage-3 detail fetch. Phase 2 wires the scoring
   * threshold in here; the default targets current-term software listings.
   */
  detailSelector?: (listing: DetailCandidate) => boolean;
  /** Injected for tests; the per-site rate limit awaits it. */
  sleep?: (ms: number) => Promise<void>;
}

/** Narrow field set handed to the detail-stage selector (perf: no postingText). */
const DETAIL_CANDIDATE_SELECT = {
  id: true,
  track: true,
  url: true,
  terms: true,
  category: true,
  dismissed: true,
  likelyClosed: true,
  saved: true,
  finalScore: true,
  ruleScore: true,
  gateScore: true,
  disqualified: true,
  detailFetchedAt: true,
  detailFetchStatus: true,
  firstSeen: true,
} as const;

export type DetailCandidate = Pick<Listing, keyof typeof DETAIL_CANDIDATE_SELECT>;

export interface SourceRunSummary {
  source: string;
  ok: boolean;
  error?: string;
  itemsSeen: number;
  itemsNew: number;
  itemsUpdated: number;
  /** Per-item ingest failures (item skipped, run continued). */
  itemsFailed: number;
}

export interface RunSummary {
  startedAt: Date;
  finishedAt: Date;
  sources: SourceRunSummary[];
  likelyClosed: number;
  detailFetched: number;
  detailErrors: number;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

// intern-list terms are often unmappable (empty), so an empty terms array
// passes the term filter rather than being excluded.
const defaultDetailSelector = (listing: DetailCandidate): boolean =>
  !listing.dismissed &&
  !listing.likelyClosed &&
  (listing.terms.length === 0 || listing.terms.some(isWantedTerm)) &&
  (listing.category === null || /software|engineering|swe/i.test(listing.category));

/** Exported for the merge-split path, which resolves the same company row. */
export async function upsertCompany(name: string, faangPlus: boolean) {
  const normalizedName = normalizeCompany(name);
  const { _count, ...company } = await prisma.company.upsert({
    where: { normalizedName },
    create: { name, normalizedName, faangPlus },
    // faangPlus is only ever raised, never lowered, by source data.
    update: faangPlus ? { faangPlus: true } : {},
    include: { _count: { select: { listings: true } } },
  });
  // A company row can exist before any listing does: networking creates one
  // for a contact, spelled however it was typed ("google"). Until the row's
  // first listing attaches, the SOURCE's spelling replaces it — after that,
  // the name is stable (this never renames a company that has listings).
  // Only runs when the spellings differ, and is a no-op once listings exist.
  if (company.name !== name && _count.listings === 0) {
    const { count } = await prisma.company.updateMany({
      where: { id: company.id, listings: { none: {} } },
      data: { name },
    });
    if (count === 1) return { ...company, name };
  }
  return company;
}

/**
 * The field mapping from a NormalizedListing to a NEW Listing row — every
 * derived field (normalizedTitle, dedupKey, countries, canonical url,
 * requisitionId, posting-text hash) computed by the same helpers the dedup
 * pass uses.
 *
 * Exported because `splitMerge` (lib/ingestion/split.ts) rebuilds a listing
 * that was merged away and MUST produce the row the pipeline would have
 * created — in particular the dedupKey and normalizedTitle, or the next
 * ingestion run would simply merge it back. `sources` is the caller's
 * business: the run path creates a source row, the split path moves one.
 */
export function buildListingCreateData(
  item: NormalizedListing,
  companyId: string,
  now: Date,
) {
  return {
    companyId,
    track: item.track,
    title: item.title,
    normalizedTitle: normalizeTitle(item.title),
    dedupKey: buildDedupKey(item.company, item.title, item.locations, item.remote),
    locations: item.locations,
    countries: deriveCountries(item.locations, item.remote),
    remote: item.remote,
    url: canonicalizeUrl(item.url),
    requisitionId: extractRequisitionId(item.url),
    category: item.category,
    terms: item.terms,
    sponsorship: item.sponsorship,
    salary: item.salary,
    degrees: item.degrees,
    postingText: item.postingText,
    postingTextHash: item.postingText ? sha256(item.postingText) : null,
    postedAt: item.postedAt,
    deadline: item.deadline,
    firstSeen: now,
    lastSeen: now,
    likelyClosed: false,
    // Text read straight from the posting's own ATS is the detail fetch's
    // result already; marking it fetched saves a second request per posting.
    ...(item.fetchedFromAts && item.postingText
      ? { atsKind: item.fetchedFromAts, detailFetchedAt: now, detailFetchStatus: "ok" }
      : {}),
  };
}

/**
 * A listing first found through intern-list links to jobright's page, which
 * only shows the employer's link to signed-in users. When another source
 * brings the same role with the employer's own link, that link becomes the
 * listing's: Apply goes straight to the posting, its job id joins the merge
 * guard, and the posting is queued for a detail fetch from the real page.
 * jobright's page stays reachable through its ListingSource row.
 */
function adoptEmployerLink(
  current: { url: string; requisitionId: string | null } | null | undefined,
  item: NormalizedListing,
) {
  if (!current || !isJobrightUrl(current.url) || isJobrightUrl(item.url)) return {};
  return {
    url: canonicalizeUrl(item.url),
    requisitionId: current.requisitionId ?? extractRequisitionId(item.url),
    detailFetchedAt: null,
  };
}

/**
 * Terms this source names that the listing doesn't have yet. They are added to
 * the others, never put in their place: a listing is ruled out when none of its
 * terms is of use, and sources disagree about them.
 */
function adoptTerms(current: { terms: string[] } | null | undefined, item: NormalizedListing) {
  const added = item.terms.filter((t) => !current?.terms.includes(t));
  return current && added.length > 0 ? { terms: [...current.terms, ...added], scoringConfigHash: null } : {};
}

/** What the dedup and merge steps read of a listing already in the catalog. */
const MERGE_TARGET_SELECT = {
  id: true,
  track: true,
  url: true,
  requisitionId: true,
  dedupKey: true,
  normalizedTitle: true,
  locations: true,
  remote: true,
  terms: true,
  postingText: true,
  // Read by the merge path to tell a reopening from a routine re-merge.
  likelyClosed: true,
  sources: { select: { source: true, url: true } },
} as const;

/** The listing for this very posting on Greenhouse, Lever or Ashby, whichever company it was filed under. */
async function findOnBoard(url: string, requisitionId: string) {
  const board = boardFromUrl(url);
  if (!board) return undefined;
  const sameId = await prisma.listing.findMany({ where: { requisitionId }, select: MERGE_TARGET_SELECT });
  return sameId.find((l) => {
    const other = boardFromUrl(l.url);
    return other !== null && boardKey(other) === boardKey(board);
  });
}

/** Ingest one normalized listing: update its per-source row, or dedup + create. */
async function ingestListing(
  item: NormalizedListing,
  now: Date,
  log: (m: string) => void,
): Promise<"new" | "updated"> {
  const company = await upsertCompany(item.company, item.companyFaangPlus);
  const normalizedTitle = normalizeTitle(item.title);
  const bucket = locationBucket(item.locations, item.remote);
  const dedupKey = buildDedupKey(item.company, item.title, item.locations, item.remote);
  const canonicalUrl = canonicalizeUrl(item.url);
  const requisitionId = extractRequisitionId(item.url);
  // ListingSource.raw is a required Json column; plain null is rejected by
  // Prisma, so an adapter omitting raw degrades to an empty object.
  const raw = JSON.parse(JSON.stringify(item.raw ?? {}));

  const existingSource = await prisma.listingSource.findUnique({
    where: { source_sourceUid: { source: item.source, sourceUid: item.sourceUid } },
  });

  if (existingSource) {
    // Anything that changes a scoring input clears scoringConfigHash so the
    // next scoring pass picks the row up — see "score self-invalidation".
    const current = await prisma.listing.findUnique({
      where: { id: existingSource.listingId },
      select: {
        postingText: true,
        likelyClosed: true,
        deadline: true,
        url: true,
        requisitionId: true,
        locations: true,
        countries: true,
        remote: true,
        terms: true,
      },
    });
    const reopened = item.active && current?.likelyClosed === true;
    const deadlineChanged =
      item.deadline !== undefined &&
      item.deadline.getTime() !== (current?.deadline?.getTime() ?? NaN);
    // Derived from the listing's own locations, so listings created before a
    // place was recognised catch up the next time they're seen.
    const countries = current ? deriveCountries(current.locations, current.remote) : [];
    const countriesChanged = current !== null && countries.join() !== current.countries.join();

    await prisma.$transaction([
      prisma.listingSource.update({
        where: { id: existingSource.id },
        data: { lastSeen: now, active: item.active, url: item.url, raw },
      }),
      prisma.listing.update({
        where: { id: existingSource.listingId },
        data: {
          lastSeen: now,
          ...(item.active ? { likelyClosed: false } : {}),
          ...(item.salary ? { salary: item.salary } : {}),
          ...(item.deadline ? { deadline: item.deadline } : {}),
          ...(item.sponsorship ? { sponsorship: item.sponsorship } : {}),
          ...(countriesChanged ? { countries } : {}),
          ...(reopened || deadlineChanged || countriesChanged ? { scoringConfigHash: null } : {}),
          ...adoptTerms(current, item),
          ...adoptEmployerLink(current, item),
        },
      }),
    ]);
    // Keep the richer posting text without clobbering stage-3 fetched text.
    if (item.postingText) {
      if (!current?.postingText || current.postingText.length < item.postingText.length) {
        await prisma.listing.update({
          where: { id: existingSource.listingId },
          data: {
            postingText: item.postingText,
            postingTextHash: sha256(item.postingText),
            scoringConfigHash: null,
          },
        });
      }
    }
    return "updated";
  }

  // New per-source record: dedup against this company's existing listings in
  // the same location bucket before creating a canonical row.
  const companyListings = await prisma.listing.findMany({
    where: { companyId: company.id },
    select: MERGE_TARGET_SELECT,
  });
  // An internship and a full-time role are never one posting, however alike
  // their titles. Only a shared requisition id (below) says otherwise.
  const candidates: MergeCandidate[] = companyListings
    .filter((l) => l.track === item.track && locationBucket(l.locations, l.remote) === bucket)
    .map((l) => ({
      id: l.id,
      url: canonicalizeUrl(l.url),
      requisitionId: l.requisitionId,
      dedupKey: l.dedupKey,
      normalizedTitle: l.normalizedTitle,
      links: l.sources,
    }));

  // A requisition id proves identity even across location buckets (sources
  // spell locations differently), so check it company-wide first. On a job
  // board it's unique across companies too, and sources spell those
  // differently as well: "Netic" and "Cybernetic Labs" are one board.
  const reqMatch = requisitionId
    ? (companyListings.find((l) => l.requisitionId === requisitionId) ??
      (await findOnBoard(item.url, requisitionId)))
    : undefined;

  const decision = reqMatch
    ? ({
        action: "merge",
        targetId: reqMatch.id,
        reason: `req id match (${companyListings.includes(reqMatch) ? "company-wide" : "same job board"}): ${requisitionId}`,
      } as const)
    : decideMerge({ source: item.source, url: canonicalUrl, requisitionId, dedupKey, normalizedTitle }, candidates);

  const sourceRow = {
    source: item.source,
    sourceUid: item.sourceUid,
    url: item.url,
    active: item.active,
    firstSeen: now,
    lastSeen: now,
    raw,
  };

  if (decision.action === "merge") {
    const target = reqMatch ?? companyListings.find((l) => l.id === decision.targetId);
    const mergedFromEntry = {
      source: item.source,
      sourceUid: item.sourceUid,
      url: item.url,
      reason: decision.reason,
      mergedAt: now.toISOString(),
    };
    // Same self-invalidation rule the update path above follows. A merge that
    // brings in the first real description, or that reopens a listing marked
    // closed, has changed a scoring input: without clearing the hash the
    // listing stays scored on its title alone until something unrelated
    // happens to invalidate it — and posting text is exactly what stage 2 is
    // gated on, so the merge that earns a listing an LLM pass would not
    // trigger one.
    const adoptsPostingText = Boolean(
      item.postingText &&
        (!target?.postingText || target.postingText.length < item.postingText.length),
    );
    const reopened = item.active && target?.likelyClosed === true;

    await prisma.$transaction([
      prisma.listingSource.create({ data: { ...sourceRow, listingId: decision.targetId } }),
      prisma.listing.update({
        where: { id: decision.targetId },
        data: {
          lastSeen: now,
          likelyClosed: item.active ? false : undefined,
          mergedFrom: { push: mergedFromEntry },
          ...(item.salary ? { salary: item.salary } : {}),
          ...(adoptsPostingText
            ? { postingText: item.postingText, postingTextHash: sha256(item.postingText!) }
            : {}),
          ...(adoptsPostingText || reopened ? { scoringConfigHash: null } : {}),
          ...adoptTerms(target, item),
          ...adoptEmployerLink(target, item),
        },
      }),
    ]);
    log(`merged ${item.source}:${item.sourceUid} into listing ${decision.targetId} (${decision.reason})`);
    return "updated";
  }

  await prisma.listing.create({
    data: {
      ...buildListingCreateData(item, company.id, now),
      sources: { create: sourceRow },
    },
  });
  return "new";
}

/** How far apart the payloads we keep for one source are. */
const RAW_EVERY_HOURS = 6;

/**
 * Hourly runs download nearly the same file, and a month of every copy was most
 * of the database and of each backup. A run gives its copy up when one that
 * ended the same way kept its own in the last few hours. The first run to go
 * wrong has none to defer to, so its evidence stays.
 */
async function dropRepeatPayload(run: IngestRun, ended: { ok: boolean; error: string | null }): Promise<void> {
  const kept = await prisma.ingestRun.findFirst({
    where: {
      source: run.source,
      ok: ended.ok,
      error: ended.error === null ? null : { not: null },
      rawGz: { not: null },
      startedAt: { gt: new Date(run.startedAt.getTime() - RAW_EVERY_HOURS * 60 * 60 * 1000) },
      NOT: { id: run.id },
    },
    select: { id: true },
  });
  if (kept) await prisma.ingestRun.update({ where: { id: run.id }, data: { rawGz: null } });
}

async function runAdapter(
  adapter: SourceAdapter,
  now: Date,
  fetchImpl: typeof globalThis.fetch,
  log: (m: string) => void,
): Promise<SourceRunSummary> {
  const run = await prisma.ingestRun.create({
    data: { source: adapter.id, startedAt: now },
  });
  const summary: SourceRunSummary = {
    source: adapter.id,
    ok: false,
    itemsSeen: 0,
    itemsNew: 0,
    itemsUpdated: 0,
    itemsFailed: 0,
  };

  // Persist a raw payload the moment the adapter has it — BEFORE parsing — so
  // a parser crash still leaves the payload for debugging. One identical to the
  // last we kept stores only its hash. Last call wins (fallback paths).
  let rawPersisted = false;
  const persistRaw = async (payload: string) => {
    const rawSha = sha256(payload);
    const prev = await prisma.ingestRun.findFirst({
      where: { source: adapter.id, ok: true, rawGz: { not: null }, NOT: { id: run.id } },
      orderBy: { startedAt: "desc" },
      select: { rawSha256: true },
    });
    await prisma.ingestRun.update({
      where: { id: run.id },
      data: {
        rawSha256: rawSha,
        rawGz: prev?.rawSha256 === rawSha ? null : gzipSync(payload),
      },
    });
    rawPersisted = true;
  };

  try {
    const ctx: FetchContext = {
      fetch: fetchImpl,
      userAgent: DEFAULT_USER_AGENT(),
      now,
      log: (m) => log(`[${adapter.id}] ${m}`),
      saveRaw: persistRaw,
    };
    const result = await adapter.fetch(ctx);

    // Adapters that never called ctx.saveRaw still get their payload stored.
    if (!rawPersisted) await persistRaw(result.rawPayload);

    // Lists keep their closed postings, going back months. One we never saw
    // open is no use to anyone, and one we already know is closed has nothing
    // new to say.
    const known = new Map(
      (
        await prisma.listingSource.findMany({
          where: { source: adapter.id },
          select: { sourceUid: true, active: true },
        })
      ).map((r) => [r.sourceUid, r.active]),
    );
    const items = result.listings.filter((item) => item.active || known.get(item.sourceUid) === true);
    summary.itemsSeen = items.length;
    for (const item of items) {
      try {
        const outcome = await ingestListing(withoutZeroBytes(item), now, log);
        if (outcome === "new") summary.itemsNew += 1;
        else summary.itemsUpdated += 1;
      } catch (err) {
        summary.itemsFailed += 1;
        log(`[${adapter.id}] failed to ingest ${item.sourceUid}: ${String(err)}`);
      }
    }
    if (result.unverified?.length) {
      // Matched in code, not with startsWith: that becomes SQL LIKE, where a
      // "_" in a board's name would match any character.
      const prefixes = result.unverified;
      const rows = await prisma.listingSource.findMany({
        where: { source: adapter.id, active: true },
        select: { id: true, sourceUid: true },
      });
      const ids = rows.filter((r) => prefixes.some((p) => r.sourceUid.startsWith(p))).map((r) => r.id);
      if (ids.length > 0) {
        await prisma.listingSource.updateMany({ where: { id: { in: ids } }, data: { lastSeen: now } });
      }
    }
    summary.ok = true;
    const error = summary.itemsFailed > 0 ? `${summary.itemsFailed} of ${summary.itemsSeen} items failed to ingest` : null;
    await prisma.ingestRun.update({
      where: { id: run.id },
      data: {
        finishedAt: new Date(),
        ok: true,
        itemsSeen: summary.itemsSeen,
        itemsNew: summary.itemsNew,
        itemsUpdated: summary.itemsUpdated,
        error,
      },
    });
    await dropRepeatPayload(run, { ok: true, error });
  } catch (err) {
    summary.error = err instanceof Error ? err.message : String(err);
    log(`[${adapter.id}] run FAILED: ${summary.error}`);
    await prisma.ingestRun.update({
      where: { id: run.id },
      data: { finishedAt: new Date(), ok: false, error: summary.error },
    });
    await dropRepeatPayload(run, { ok: false, error: summary.error });
  }
  return summary;
}

/**
 * Listings whose every source row is inactive or unseen this run → likelyClosed.
 * Rows from an `unsure` source (it failed, or some of its items did) count as
 * seen: an outage must not close that source's catalog, and must not keep the
 * other sources' closed listings open either. One from a source that shows only
 * its newest (`partial`) counts for as long as its own page was up recently.
 * Clearing scoringConfigHash is what makes the "posting closed" disqualifier
 * actually fire: without it a listing that closes after being scored would keep
 * its score and stay visible forever.
 */
async function markLikelyClosed(runStart: Date, unsure: string[], partial: string[]): Promise<number> {
  const recently = new Date(runStart.getTime() - GONE_AFTER_DAYS * 24 * 60 * 60 * 1000);
  const there = [
    { lastSeen: { gte: runStart } },
    { source: { in: unsure } },
    { source: { in: partial }, lastSeen: { gte: recently } },
  ];
  const result = await prisma.listing.updateMany({
    where: { likelyClosed: false, sources: { none: { active: true, OR: there } } },
    data: { likelyClosed: true, scoringConfigHash: null },
  });
  return result.count;
}

export interface DetailStageOptions {
  now?: Date;
  fetchImpl?: typeof globalThis.fetch;
  /** Defaults to the term/category heuristic; Phase 2 passes a score gate. */
  selector?: (l: DetailCandidate) => boolean;
  /**
   * Gate on the text-independent score, applied in SQL so the candidate set
   * stays small. Listings never scored (gateScore null) are included: a brand
   * new listing should not wait a full cycle for its first fetch.
   */
  minGateScore?: number;
  log?: (m: string) => void;
  /** Injected for tests; the per-site rate limit awaits it. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Stage 3 as a standalone step, so a full cycle can run
 * ingest → provisional score → detail fetch → final score.
 */
export function runDetailFetch(
  opts: DetailStageOptions = {},
): Promise<{ fetched: number; errors: number }> {
  return runDetailStage(
    opts.now ?? new Date(),
    opts.fetchImpl ?? globalThis.fetch,
    opts.selector ?? defaultDetailSelector,
    opts.log ?? ((m: string) => console.log(m)),
    opts.minGateScore,
    opts.sleep,
  );
}

/** Statuses that say the posting itself is gone — never worth refetching. */
const GONE_STATUSES = ["http_404", "http_410", "gone"];

/**
 * Failures that are usually momentary (a rate limit, a flaky gateway, a
 * dropped connection). These come back the next day rather than waiting out
 * the full refetch window with no text.
 */
const TRANSIENT_STATUSES = ["fetch_failed", "http_403", "http_408", "http_429", "http_500", "http_502", "http_503", "http_504"];
const TRANSIENT_RETRY_HOURS = 20;

/**
 * A numeric env setting, falling back on anything unparseable or negative: a
 * typo must not become NaN, which here would silently mean "fetch nothing".
 */
function envNumber(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

function siteOfUrl(url: string): string {
  try {
    return siteOf(new URL(url).hostname);
  } catch {
    return "";
  }
}

/**
 * How a site that answers HTTP 429 is treated. Workday turns away half or more
 * of what it's asked, the same company saying yes, no and yes again within a
 * minute, so one refusal says little: each one in a row doubles the wait before
 * the next request, and only a long streak ends the site's turn. The run has to
 * end within the hour as well, so no site gets more than a quarter of one.
 */
const MAX_REFUSALS = 8;
const MAX_SITE_MS = 15 * 60 * 1000;
const waitAfterRefusals = (inARow: number): number => Math.min(60_000, 1000 * 2 ** (inARow - 1));
/** A refused posting is asked for again a few runs later, not the next day. */
const REFUSED_RETRY_HOURS = 3;

/**
 * Run `work` over `items` with one queue per site and up to `concurrency`
 * sites in flight. Requests to one site stay strictly sequential (on top of
 * net.ts's spacing), so going wider only ever means more *sites* at once, never
 * more pressure on any one of them. Returns how many items were left for the
 * next run, by a site that kept refusing or ran out of time.
 */
async function forEachBySite<T extends { url: string }>(
  items: readonly T[],
  concurrency: number,
  sleep: (ms: number) => Promise<void>,
  work: (item: T) => Promise<"refused" | "done">,
): Promise<number> {
  const pending = [...Map.groupBy(items, (item) => siteOfUrl(item.url)).values()];
  let skipped = 0;
  const lanes = Array.from({ length: Math.max(1, Math.min(concurrency, pending.length)) }, async () => {
    for (let queue = pending.shift(); queue; queue = pending.shift()) {
      const started = Date.now();
      let refusals = 0;
      for (const [i, item] of queue.entries()) {
        if (refusals >= MAX_REFUSALS || Date.now() - started > MAX_SITE_MS) {
          skipped += queue.length - i;
          break;
        }
        if (refusals > 0) await sleep(waitAfterRefusals(refusals));
        refusals = (await work(item)) === "refused" ? refusals + 1 : 0;
      }
    }
  });
  await Promise.all(lanes);
  return skipped;
}

type StoredListing = { id: string; url: string; postingText: string | null; requisitionId: string | null; deadline: Date | null };

/**
 * Persist one fetch outcome. New posting text (or a CHANGED deadline)
 * invalidates the stored score: clearing the config hash makes the next
 * scoring pass pick the listing up. An unchanged deadline must not
 * invalidate, or every re-fetch would force a pointless rescore.
 */
async function storeDetailResult(listing: StoredListing, fetched: DetailResult, now: Date): Promise<void> {
  const result = withoutZeroBytes(fetched);
  const richer =
    result.postingText &&
    (!listing.postingText || listing.postingText.length < result.postingText.length);
  await prisma.listing.update({
    where: { id: listing.id },
    data: {
      atsKind: result.atsKind,
      detailFetchedAt: now,
      detailFetchStatus: result.status,
      ...(richer
        ? {
            postingText: result.postingText,
            postingTextHash: sha256(result.postingText!),
            scoringConfigHash: null,
          }
        : {}),
      ...(result.deadline &&
      result.deadline.getTime() !== (listing.deadline?.getTime() ?? NaN)
        ? { deadline: result.deadline, scoringConfigHash: null }
        : {}),
      ...(result.requisitionId && !listing.requisitionId
        ? { requisitionId: result.requisitionId }
        : {}),
    },
  });
}

function detailContext(
  now: Date,
  fetchImpl: typeof globalThis.fetch,
  log: (m: string) => void,
  sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
): DetailContext {
  return {
    fetch: fetchImpl,
    userAgent: DEFAULT_USER_AGENT(),
    now,
    log: (m) => log(`[detail] ${m}`),
    sleep,
    robotsCache: new Map(),
    urlCache: new Map(),
  };
}

/**
 * Fetch one listing's posting page right now, outside the cycle — for the
 * detail panel's "Run Claude assessment", which needs the text first. Same
 * parsers, etiquette and write as the scheduled stage.
 */
export async function fetchDetailForListing(
  listingId: string,
  opts: { now?: Date; fetchImpl?: typeof globalThis.fetch; log?: (m: string) => void } = {},
): Promise<{ status: string; hasText: boolean } | null> {
  const now = opts.now ?? new Date();
  const listing = await prisma.listing.findUnique({
    where: { id: listingId },
    select: { id: true, url: true, postingText: true, requisitionId: true, deadline: true },
  });
  if (!listing) return null;
  const ctx = detailContext(now, opts.fetchImpl ?? globalThis.fetch, opts.log ?? ((m) => console.log(m)));
  const result = await fetchDetail(listing.url, ctx);
  await storeDetailResult(listing, result, now);
  return { status: result.status, hasText: Boolean(result.postingText || listing.postingText) };
}

async function runDetailStage(
  now: Date,
  fetchImpl: typeof globalThis.fetch,
  selector: (l: DetailCandidate) => boolean,
  log: (m: string) => void,
  minGateScore?: number,
  sleep?: (ms: number) => Promise<void>,
): Promise<{ fetched: number; errors: number }> {
  const refetchDays = envNumber("DETAIL_REFETCH_DAYS", 14);
  const maxPerRun = envNumber("DETAIL_MAX_PER_RUN", 1500);
  const concurrency = Math.max(1, Math.floor(envNumber("DETAIL_CONCURRENCY", 8)));
  const staleBefore = new Date(now.getTime() - refetchDays * 24 * 60 * 60 * 1000);
  const retryBefore = new Date(now.getTime() - TRANSIENT_RETRY_HOURS * 60 * 60 * 1000);
  const refusedBefore = new Date(now.getTime() - REFUSED_RETRY_HOURS * 60 * 60 * 1000);

  // Narrow select: only what the selector needs (postingText alone can be
  // 20KB/row). Never-fetched listings first, then stalest refetches, so a
  // sustained influx of new listings can't starve refreshes forever. Best
  // scores lead within each: a site may only answer some of them this run.
  const candidates = await prisma.listing.findMany({
    where: {
      likelyClosed: false,
      dismissed: false,
      disqualified: false,
      ...(minGateScore === undefined
        ? {}
        : { OR: [{ gateScore: { gte: minGateScore } }, { gateScore: null }] }),
      AND: [
        {
          OR: [
            { detailFetchedAt: null },
            { detailFetchedAt: { lt: staleBefore }, detailFetchStatus: { notIn: GONE_STATUSES } },
            { detailFetchedAt: { lt: retryBefore }, detailFetchStatus: { in: TRANSIENT_STATUSES } },
            { detailFetchedAt: { lt: refusedBefore }, detailFetchStatus: "http_429" },
          ],
        },
      ],
    },
    select: DETAIL_CANDIDATE_SELECT,
    orderBy: [
      { detailFetchedAt: { sort: "asc", nulls: "first" } },
      { gateScore: { sort: "desc", nulls: "first" } },
      { firstSeen: "desc" },
    ],
  });

  // No site gets more than half a run. All of Workday is one site, and a long
  // queue there that keeps being refused would otherwise fill every run and
  // leave the others waiting for good.
  const mostPerSite = Math.ceil(maxPerRun / 2);
  const perSite = new Map<string, number>();
  const selectedIds: string[] = [];
  for (const candidate of candidates.filter(selector)) {
    if (selectedIds.length >= maxPerRun) break;
    const site = siteOfUrl(candidate.url);
    const taken = perSite.get(site) ?? 0;
    if (taken >= mostPerSite) continue;
    perSite.set(site, taken + 1);
    selectedIds.push(candidate.id);
  }
  const rows = await prisma.listing.findMany({
    where: { id: { in: selectedIds } },
    select: { id: true, url: true, postingText: true, requisitionId: true, deadline: true },
  });
  // The second query returns them in no particular order.
  const byId = new Map(rows.map((row) => [row.id, row]));
  const selected = selectedIds.flatMap((id) => byId.get(id) ?? []);
  const ctx = detailContext(now, fetchImpl, log, sleep);
  log(`[detail] fetching ${selected.length} posting(s), ${concurrency} site(s) at a time`);

  let fetched = 0;
  let errors = 0;
  const skipped = await forEachBySite(selected, concurrency, ctx.sleep, async (listing) => {
    let result: DetailResult;
    try {
      result = await fetchDetail(listing.url, ctx);
    } catch (err) {
      errors += 1;
      log(`[detail] ${listing.id} threw: ${String(err)}`);
      return "done";
    }
    const outcome = result.status === "http_429" ? "refused" : "done";
    try {
      await storeDetailResult(listing, result, now);
    } catch (err) {
      errors += 1;
      log(`[detail] ${listing.id} write failed: ${String(err)}`);
      return outcome;
    }
    fetched += 1;
    if (result.status !== "ok") errors += 1;
    return outcome;
  });
  if (skipped > 0) log(`[detail] left ${skipped} posting(s) for the next run: their sites kept refusing or ran out of time`);
  return { fetched, errors };
}

/** Null out gzipped payloads past the retention window (rows are kept). */
async function pruneRawPayloads(now: Date): Promise<void> {
  const retentionDays = Number(process.env.RAW_RETENTION_DAYS ?? 30);
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  await prisma.ingestRun.updateMany({
    where: { startedAt: { lt: cutoff }, rawGz: { not: null } },
    data: { rawGz: null },
  });
}

export async function runIngestion(opts: PipelineOptions = {}): Promise<RunSummary> {
  const now = opts.now ?? new Date();
  const fetchImpl = opts.fetchImpl ?? globalThis.fetch;
  const log = opts.log ?? ((m: string) => console.log(m));
  const registry = opts.adapterOverride ?? adapters;
  const selected = opts.sources
    ? registry.filter((a) => opts.sources!.includes(a.id))
    : registry;

  const sources: SourceRunSummary[] = [];
  for (const adapter of selected) {
    sources.push(await runAdapter(adapter, now, fetchImpl, log));
  }

  const sure = new Set(sources.filter((s) => s.ok && s.itemsFailed === 0).map((s) => s.source));
  await recheckPostings(selected, now, detailContext(now, fetchImpl, log, opts.sleep), log);
  const likelyClosed = await markLikelyClosed(
    now,
    registry.map((a) => a.id).filter((id) => !sure.has(id)),
    registry.filter((a) => a.stillOpen).map((a) => a.id),
  );

  let detail = { fetched: 0, errors: 0 };
  if (!opts.skipDetail) {
    detail = await runDetailStage(
      now,
      fetchImpl,
      opts.detailSelector ?? defaultDetailSelector,
      log,
    );
  }

  await pruneRawPayloads(now);

  return {
    startedAt: now,
    finishedAt: new Date(),
    sources,
    likelyClosed,
    detailFetched: detail.fetched,
    detailErrors: detail.errors,
  };
}
