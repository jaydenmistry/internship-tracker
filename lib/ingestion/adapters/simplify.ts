import { createHash } from "node:crypto";
import { load } from "cheerio";
import {
  NormalizedListingSchema,
  type AdapterResult,
  type FetchContext,
  type NormalizedListing,
  type RecordNormalizeResult,
  type SourceAdapter,
} from "./types";
import { trackOf, type Track } from "@/lib/tracks";
import { isInternshipForAnotherTerm, isSoftwareTitle } from "../new-grad";
import { FIRST_TERM, isForAnotherTerm, isWantedTerm, LAST_TERM } from "../terms";

/**
 * Simplify's two lists, SimplifyJobs/Summer2027-Internships and
 * SimplifyJobs/New-Grad-Positions. They share one format, so one adapter reads
 * both; `SimplifyList` holds what differs.
 *
 * Primary source: `.github/scripts/listings.json` on the `dev` branch — a JSON
 * array of listing objects. Kept, when `is_visible`:
 * - internships for a term we track (../terms.ts), or for none at all: a term
 *   of "N/A" means the posting never says, not that it's for another one;
 * - new-grad roles in software or close to it.
 * That INCLUDES `active === false` ones (the pipeline needs those for
 * likely-closed detection).
 *
 * The FAANG+ (🔥) marker exists only in the README, so a light second pass
 * extracts the 🔥 company-name set from the README's HTML tables. A README
 * fetch failure never fails the adapter — we just proceed without the flag.
 *
 * Fallback (only when listings.json returns non-200 or unparseable JSON):
 * parse the README's HTML tables directly.
 */

interface SimplifyList {
  /** Adapter id, and ListingSource.source. */
  id: string;
  displayName: string;
  repo: string;
  /** What a posting is when its title doesn't say. */
  track: Track;
  /** Whether a visible entry belongs in the tracker. */
  wants(entry: Dict): boolean;
  /** The same for a README row, which has only its title to go by. */
  wantsTitle(title: string): boolean;
  /** Said when a stored record no longer qualifies. */
  wanted: string;
  /** What the README's tables are for: they carry no term of their own. */
  readmeTerms: string[];
}

/** The terms an entry names; "N/A" is Simplify's way of saying none. */
function namedTerms(entry: Dict): string[] {
  const terms = Array.isArray(entry.terms) ? entry.terms : [];
  return terms.filter((t): t is string => typeof t === "string" && !/^\s*(?:n\/?a)?\s*$/i.test(t));
}

const INTERNSHIPS: SimplifyList = {
  id: "simplify",
  displayName: "Simplify (Summer 2027 Internships)",
  repo: "SimplifyJobs/Summer2027-Internships",
  track: "INTERNSHIP",
  wants(entry) {
    const terms = namedTerms(entry);
    if (terms.length > 0) return terms.some(isWantedTerm);
    return typeof entry.title === "string" && this.wantsTitle(entry.title);
  },
  wantsTitle: (title) => !isForAnotherTerm(title),
  wanted: `a visible listing for ${FIRST_TERM} to ${LAST_TERM}, or for no stated term`,
  // This README is the Summer 2027 list; the other terms have their own.
  readmeTerms: ["Summer 2027"],
};

/** Simplify files hardware and product management here too; those need a title that says software. */
const SOFTWARE_CATEGORY_RE = /software|data|\bai\b|\bml\b|machine learning|quant/i;

const NEW_GRAD: SimplifyList = {
  id: "simplify-new-grad",
  displayName: "Simplify (New Grad)",
  repo: "SimplifyJobs/New-Grad-Positions",
  track: "FULL_TIME",
  wants(entry) {
    const title = typeof entry.title === "string" ? entry.title : "";
    if (isInternshipForAnotherTerm(title)) return false;
    return (typeof entry.category === "string" && SOFTWARE_CATEGORY_RE.test(entry.category)) || this.wantsTitle(title);
  },
  wantsTitle: (title) => isSoftwareTitle(title) && !isInternshipForAnotherTerm(title),
  wanted: "a visible software role",
  readmeTerms: [],
};

const fileUrl = (list: SimplifyList, path: string): string =>
  `https://raw.githubusercontent.com/${list.repo}/dev/${path}`;

/** README legend markers. 🔥 lives on the company cell; the rest on role/company text. */
const MARKER_FAANG = "🔥";
const MARKER_CLOSED = "🔒";
const MARKER_NO_SPONSORSHIP = "🛂";
const MARKER_CITIZENSHIP = "🇺🇸";
const MARKER_ADVANCED_DEGREE = "🎓";
const MARKER_STRIP_RE = /🔥|🔒|🛂|🇺🇸|🎓/gu;

type Dict = Record<string, unknown>;

function isDict(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Case/whitespace-insensitive company-name key for FAANG+ matching. */
function companyKey(name: string): string {
  return name.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
}

/** Text without the legend's emoji: the new-grad list puts them inside the company link ("🔥 IBM"). */
function withoutMarkers(text: string): string {
  return text.replace(MARKER_STRIP_RE, "").replace(/\s+/g, " ").trim();
}

function unixSecondsToDate(value: unknown): Date | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0
    ? new Date(value * 1000)
    : undefined;
}

/** Visible, and what the list is for. Inactive entries are deliberately kept. */
function isWanted(entry: unknown, list: SimplifyList): entry is Dict {
  return isDict(entry) && entry.is_visible === true && list.wants(entry);
}

/**
 * Extract the set of 🔥 (FAANG+) company names from the README. Companies sit
 * in table cells as anchor text; the legend line ("- 🔥 FAANG+ company") is
 * plain markdown, not a table cell, so it is naturally excluded.
 * Returns names as written; callers compare via {@link companyKey}.
 */
export function extractFaangCompanies(readmeHtml: string): Set<string> {
  const $ = load(readmeHtml);
  const names = new Set<string>();
  $("td").each((_, td) => {
    const cell = $(td);
    if (!cell.text().includes(MARKER_FAANG)) return;
    const anchor = cell.find('a[href*="simplify.jobs/c/"]').first();
    const name = withoutMarkers((anchor.length > 0 ? anchor : cell.find("a").first()).text());
    if (name) names.add(name);
  });
  return names;
}

/** Map one raw listings.json entry to a NormalizedListing candidate. */
function toCandidate(entry: Dict, faangKeys: Set<string>, list: SimplifyList): unknown {
  const company =
    typeof entry.company_name === "string"
      ? entry.company_name.trim()
      : entry.company_name;
  const title = typeof entry.title === "string" ? entry.title.trim() : entry.title;
  return {
    source: list.id,
    sourceUid: entry.id,
    track: typeof title === "string" ? trackOf(title, list.track) : list.track,
    company,
    title,
    // Some URLs contain unicode escapes / query junk — pass through as-is.
    url: entry.url,
    locations: entry.locations,
    category: entry.category,
    terms: namedTerms(entry),
    sponsorship: entry.sponsorship === "Other" ? undefined : entry.sponsorship,
    degrees: entry.degrees,
    postedAt: unixSecondsToDate(entry.date_posted),
    updatedAt: unixSecondsToDate(entry.date_updated),
    active: entry.active,
    companyFaangPlus:
      typeof company === "string" && faangKeys.has(companyKey(company)),
    raw: entry,
  };
}

/**
 * Normalize ONE listings.json entry — the whole per-record mapping for this
 * source, in one place. The run path calls it per entry; `splitMerge` calls it
 * with a stored `ListingSource.raw` to rebuild a listing that was merged away.
 *
 * `faangKeys` is only available on the run path (it comes from the README),
 * so a rebuilt record carries `companyFaangPlus: false`; the flag already
 * lives on the Company row and is only ever raised, never lowered.
 */
function normalizeRecord(
  entry: unknown,
  list: SimplifyList,
  faangKeys: Set<string> = new Set(),
): RecordNormalizeResult {
  if (!isWanted(entry, list)) return { ok: false, error: `entry is not ${list.wanted}` };
  const result = NormalizedListingSchema.safeParse(toCandidate(entry, faangKeys, list));
  if (result.success) return { ok: true, listing: result.data };
  return {
    ok: false,
    error: result.error.issues
      .map((issue) => `${issue.path.join(".")}: ${issue.message}`)
      .join("; "),
  };
}

function parseListingsJson(
  entries: unknown[],
  readmeText: string | undefined,
  list: SimplifyList,
  ctx: FetchContext,
): NormalizedListing[] {
  let faangKeys = new Set<string>();
  if (readmeText !== undefined) {
    faangKeys = new Set(
      [...extractFaangCompanies(readmeText)].map((name) => companyKey(name)),
    );
  }

  const listings: NormalizedListing[] = [];
  let skipped = 0;
  let firstError: string | undefined;
  for (const entry of entries) {
    // Filtered-out entries are not "skipped" — they were never wanted.
    if (!isWanted(entry, list)) continue;
    const result = normalizeRecord(entry, list, faangKeys);
    if (result.ok) {
      listings.push(result.listing);
    } else {
      skipped += 1;
      firstError ??= result.error;
    }
  }
  if (skipped > 0) {
    ctx.log(
      `skipped ${skipped} entr${skipped === 1 ? "y" : "ies"} failing validation (first error: ${firstError})`,
    );
  }
  return listings;
}

/**
 * FALLBACK parser: the README's HTML tables. Rows carry company (anchor text,
 * 🔥 prefix possible), role title, location(s) split by <br>, an application
 * link, and marker emojis. Company continuation rows (↳) inherit the previous
 * company. sourceUid = sha256 of the application URL.
 */
function parseReadmeTables(
  readmeHtml: string,
  list: SimplifyList,
  ctx: FetchContext,
): NormalizedListing[] {
  const $ = load(readmeHtml);
  const listings: NormalizedListing[] = [];
  let skipped = 0;
  let current: { company: string; faang: boolean } | undefined;

  $("tr").each((_, tr) => {
    const tds = $(tr).children("td");
    if (tds.length < 4) return; // header rows, or orphaned cell fragments

    const companyCell = tds.eq(0);
    const companyCellText = companyCell.text().trim();
    let company: string;
    let faang: boolean;
    if (companyCellText.startsWith("↳")) {
      if (!current) return;
      ({ company, faang } = current);
    } else {
      company = withoutMarkers(companyCell.find("a").first().text()) || withoutMarkers(companyCellText);
      if (!company) return;
      faang = companyCellText.includes(MARKER_FAANG);
      current = { company, faang };
    }

    const roleRaw = tds.eq(1).text().trim();
    const title = withoutMarkers(roleRaw);
    if (!title || !list.wantsTitle(title)) return;

    const markerText = `${companyCellText} ${roleRaw}`;
    const active = !markerText.includes(MARKER_CLOSED);
    // Conservative stand-in: the README only says "advanced degree required".
    const degrees = markerText.includes(MARKER_ADVANCED_DEGREE) ? ["Master's"] : [];
    let sponsorship: string | undefined;
    if (markerText.includes(MARKER_NO_SPONSORSHIP)) {
      sponsorship = "Does Not Offer Sponsorship";
    } else if (markerText.includes(MARKER_CITIZENSHIP)) {
      sponsorship = "U.S. Citizenship is Required";
    }

    const locationCell = tds.eq(2);
    locationCell.find("br").replaceWith("\n");
    const locations = locationCell
      .text()
      .split("\n")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);

    const hrefs = tds
      .eq(3)
      .find("a[href]")
      .toArray()
      .map((a) => $(a).attr("href"))
      .filter((href): href is string => typeof href === "string" && href.length > 0);
    // The apply link comes first; the trailing anchor is the simplify.jobs/p/ card.
    const url = hrefs.find((href) => !href.includes("simplify.jobs/p/")) ?? hrefs[0];
    if (url === undefined) return;

    const result = NormalizedListingSchema.safeParse({
      source: list.id,
      sourceUid: createHash("sha256").update(url).digest("hex"),
      track: trackOf(title, list.track),
      company,
      title,
      url,
      locations,
      terms: list.readmeTerms,
      sponsorship,
      degrees,
      active,
      companyFaangPlus: faang,
      raw: $.html(tr),
    });
    if (result.success) {
      listings.push(result.data);
    } else {
      skipped += 1;
    }
  });

  if (skipped > 0) {
    ctx.log(`fallback skipped ${skipped} README rows failing validation`);
  }
  return listings;
}

function createSimplifyAdapter(list: SimplifyList): SourceAdapter {
  return {
    id: list.id,
    displayName: list.displayName,

    normalizeRecord: (raw) => normalizeRecord(raw, list),

    async fetch(ctx: FetchContext): Promise<AdapterResult> {
      const headers = { "User-Agent": ctx.userAgent };

      // Raw payload is captured BEFORE parsing so parser breakage stays debuggable.
      const listingsResponse = await ctx.fetch(fileUrl(list, ".github/scripts/listings.json"), { headers });
      const listingsText = await listingsResponse.text();
      if (listingsResponse.ok) await ctx.saveRaw?.(listingsText);
      let entries: unknown[] | undefined;
      if (listingsResponse.ok) {
        try {
          const parsed: unknown = JSON.parse(listingsText);
          // An empty list would mark everything only it carries as closed.
          if (Array.isArray(parsed) && parsed.length > 0) {
            entries = parsed;
          } else {
            ctx.log("listings.json parsed but holds no entries — falling back to README");
          }
        } catch {
          ctx.log("listings.json is unparseable JSON — falling back to README");
        }
      } else {
        ctx.log(`listings.json returned HTTP ${listingsResponse.status} — falling back to README`);
      }

      // The README is needed either way: FAANG+ 🔥 pass (primary) or table
      // parsing (fallback). In the primary path its failure must not fail us.
      let readmeText: string | undefined;
      try {
        const readmeResponse = await ctx.fetch(fileUrl(list, "README.md"), { headers });
        if (readmeResponse.ok) {
          readmeText = await readmeResponse.text();
        } else {
          ctx.log(`README fetch returned HTTP ${readmeResponse.status}; proceeding without FAANG+ flags`);
        }
      } catch (error) {
        ctx.log(
          `README fetch failed (${error instanceof Error ? error.message : String(error)}); proceeding without FAANG+ flags`,
        );
      }

      if (entries !== undefined) {
        return {
          listings: parseListingsJson(entries, readmeText, list, ctx),
          rawPayload: listingsText,
        };
      }

      // Fallback path: README tables are the only remaining source of truth.
      if (readmeText === undefined) {
        throw new Error(`${list.id}: listings.json unusable and README unavailable — nothing to parse`);
      }
      ctx.log("using README table fallback parser");
      await ctx.saveRaw?.(readmeText);
      return {
        listings: parseReadmeTables(readmeText, list, ctx),
        rawPayload: readmeText,
        // It lists only part of the feed, under other ids, so a listing missing
        // from it isn't gone: count every known one as seen.
        unverified: [""],
      };
    },
  };
}

export const simplifyAdapter = createSimplifyAdapter(INTERNSHIPS);
export const simplifyNewGradAdapter = createSimplifyAdapter(NEW_GRAD);
