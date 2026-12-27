/**
 * Cross-source merge decision. Pure: no I/O, no DB, no clock — the pipeline
 * pre-filters candidates to the same normalized company + location bucket and
 * hands them here.
 *
 * Bias: toward NOT merging. A wrong merge silently hides a real listing, so
 * ambiguity always creates a separate row (the UI can split later via
 * Listing.mergedFrom, but a hidden listing is invisible).
 */

import { canonicalizeUrl, isJobrightUrl, titleSimilarity } from "./normalize";

export interface MergeCandidate {
  id: string;
  url: string;
  requisitionId: string | null;
  dedupKey: string;
  normalizedTitle: string;
  /** Every source record already in this listing. */
  links?: { source: string; url: string }[];
}

export interface MergeInput {
  source?: string;
  url: string;
  requisitionId: string | null;
  dedupKey: string;
  normalizedTitle: string;
}

export type MergeDecision =
  | { action: "merge"; targetId: string; reason: string }
  | { action: "create"; reason: string };

export const DEFAULT_FUZZY_THRESHOLD = 0.87;

/**
 * Identity of a URL for guard purposes: host, path, AND the canonical query.
 *
 * The query has to count. An ATS embedded in a company's own careers page puts
 * the job id there, so every requisition shares one path and differs only
 * after the "?" — comparing paths alone declared three distinct EquipmentShare
 * requisitions identical and merged them. `canonicalizeUrl` has already
 * dropped tracking params (utm_*, gh_src, ref, …), so what remains is
 * meaningful.
 */
function canonicalHostPath(url: string): { host: string; path: string } | null {
  try {
    const u = new URL(canonicalizeUrl(url));
    return { host: u.host.replace(/^www\./, ""), path: `${u.pathname}${u.search}` };
  } catch {
    return null;
  }
}

/** The numbers in a link that could be a job's id: four digits or more, and not a year. */
const numbersIn = (url: string): string[] => (url.match(/\d{4,}/g) ?? []).filter((n) => !/^20\d\d$/.test(n));

/**
 * Whether two links from ONE source could still be one job. A list that carries
 * a job twice links it through two of the employer's sites ("careers-x.icims.com/jobs/1631",
 * "x.jibeapply.com/jobs/1631"), so the same number turns up in both. Otherwise the
 * list itself is saying they are two jobs. jobright's own links say nothing.
 */
function couldBeOneJob(a: string, b: string): boolean {
  if (isJobrightUrl(a) || isJobrightUrl(b)) return true;
  const [x, y] = [canonicalizeUrl(a), canonicalizeUrl(b)];
  const inX = new Set(numbersIn(x));
  return x === y || numbersIn(y).some((n) => inX.has(n));
}

/**
 * Decide whether `incoming` merges into one of `candidates`.
 *
 * Rules, in order:
 * 1. Requisition-id equality proves identity — immediate merge, regardless of
 *    dedupKey or fuzzy score.
 * 2. A candidate is "in play" if its dedupKey matches exactly OR its title
 *    similarity meets the threshold (default 0.87).
 * 3. HARD GUARD — drop any in-play candidate with comparable, DIFFERING
 *    identity: both req ids non-null and different, or canonical URLs on the
 *    same host with different paths. Different hosts with no shared req id are
 *    INCONCLUSIVE (aggregator vs ATS), not differing — those stay in play,
 *    unless the incoming record's own source already has a different job there.
 * 4. Exactly one survivor → merge. Zero → create. More than one → create
 *    (ambiguous: e.g. one aggregator row matching three same-title
 *    requisitions — never guess).
 */
export function decideMerge(
  incoming: MergeInput,
  candidates: MergeCandidate[],
  opts?: { fuzzyThreshold?: number },
): MergeDecision {
  const threshold = opts?.fuzzyThreshold ?? DEFAULT_FUZZY_THRESHOLD;

  // Rule 1: proven identity short-circuits everything, fuzzy score included.
  if (incoming.requisitionId !== null) {
    const proven = candidates.find((c) => c.requisitionId === incoming.requisitionId);
    if (proven) {
      return {
        action: "merge",
        targetId: proven.id,
        reason: `req id match: ${incoming.requisitionId}`,
      };
    }
  }

  // Rule 2: in-play set.
  const inPlay: { candidate: MergeCandidate; similarity: number; viaKey: boolean }[] = [];
  for (const candidate of candidates) {
    const viaKey = candidate.dedupKey === incoming.dedupKey;
    const similarity = titleSimilarity(incoming.normalizedTitle, candidate.normalizedTitle);
    if (viaKey || similarity >= threshold) inPlay.push({ candidate, similarity, viaKey });
  }

  if (inPlay.length === 0) {
    return {
      action: "create",
      reason: `no candidates in play (0 of ${candidates.length} matched dedupKey or fuzzy >= ${threshold})`,
    };
  }

  // Rule 3: hard guard — drop comparable-but-differing identities.
  const incomingHostPath = canonicalHostPath(incoming.url);
  const survivors: typeof inPlay = [];
  const dropped: string[] = [];
  for (const entry of inPlay) {
    const { candidate } = entry;
    if (
      incoming.requisitionId !== null &&
      candidate.requisitionId !== null &&
      candidate.requisitionId !== incoming.requisitionId
    ) {
      dropped.push(
        `${candidate.id}: differing req ids (${incoming.requisitionId} vs ${candidate.requisitionId})`,
      );
      continue;
    }
    const candidateHostPath = canonicalHostPath(candidate.url);
    if (
      incomingHostPath !== null &&
      candidateHostPath !== null &&
      incomingHostPath.host === candidateHostPath.host &&
      incomingHostPath.path !== candidateHostPath.path
    ) {
      dropped.push(
        `${candidate.id}: same host ${incomingHostPath.host}, differing URLs (${incomingHostPath.path} vs ${candidateHostPath.path})`,
      );
      continue;
    }
    const sibling = candidate.links?.find((l) => l.source === incoming.source && !couldBeOneJob(l.url, incoming.url));
    if (sibling) {
      dropped.push(`${candidate.id}: ${incoming.source} lists another job there (${sibling.url})`);
      continue;
    }
    survivors.push(entry);
  }

  // Rule 4.
  if (survivors.length === 1) {
    const s = survivors[0];
    const how = s.viaKey
      ? "exact dedupKey match"
      : `fuzzy candidate ${s.similarity.toFixed(2)}`;
    return {
      action: "merge",
      targetId: s.candidate.id,
      reason: `single ${how}, identities inconclusive`,
    };
  }
  if (survivors.length === 0) {
    return {
      action: "create",
      reason: `all ${inPlay.length} in-play candidate(s) dropped by identity guard: ${dropped.join("; ")}`,
    };
  }
  return {
    action: "create",
    reason: `${survivors.length} candidates survived guard — ambiguous, creating separate listing`,
  };
}
