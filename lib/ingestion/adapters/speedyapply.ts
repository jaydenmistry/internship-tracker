import { createHash } from "node:crypto";
import * as cheerio from "cheerio";
import { z } from "zod";
import { trackOf } from "@/lib/tracks";
import { canonicalizeUrl } from "../normalize";
import { isInternshipForAnotherTerm, isSoftwareTitle } from "../new-grad";
import {
  NormalizedListingSchema,
  type AdapterResult,
  type FetchContext,
  type NormalizedListing,
  type RecordNormalizeResult,
  type SourceAdapter,
} from "./types";

/**
 * speedyapply's new-grad list for the US (speedyapply/2027-SWE-College-Jobs):
 * Markdown tables in NEW_GRAD_USA.md, rebuilt daily, holding the last four
 * months. A row links straight to the employer:
 *
 *   | <a href="…"><strong>GitHub</strong></a> | Software Engineer I | Remote - USA |
 *     $136k/yr | <a href="https://…"><img … alt="Apply"/></a> | 11d |
 *
 * The salary column, which only some of the tables have, is left out: it is one
 * figure per company (every Amazon role says $186k), not the posting's own pay.
 */

const SOURCE_ID = "speedyapply";
const LIST_URL = "https://raw.githubusercontent.com/speedyapply/2027-SWE-College-Jobs/main/NEW_GRAD_USA.md";

const DAY_MS = 86_400_000;

/** What is kept of a role: enough to rebuild the listing without the page. */
const RowSchema = z.object({
  company: z.string().min(1),
  title: z.string().min(1),
  locations: z.array(z.string().min(1)),
  url: z.string().min(1),
  postedAt: z.string().optional(),
});
type Row = z.infer<typeof RowSchema>;

const text = (html: string): string => cheerio.load(html, null, false).text().replace(/\s+/g, " ").trim();

const cellsOf = (line: string): string[] =>
  line.replace(/^\|/, "").replace(/\|$/, "").split("|").map((cell) => cell.trim());

/** One row, given what is under a heading; null when it has no name, title or link. */
function readRow(under: (heading: string) => string, now: Date): Row | null {
  const days = /^(\d+)d$/.exec(under("Age"));
  // "San Diego, CA +1": how many more there are, not which.
  const location = text(under("Location")).replace(/\s*\+\d+$/, "");
  const row = RowSchema.safeParse({
    company: text(under("Company")),
    title: text(under("Position")),
    locations: location ? [location] : [],
    url: cheerio.load(under("Posting"), null, false)("a[href]").first().attr("href"),
    postedAt: days ? new Date(now.getTime() - Number(days[1]) * DAY_MS).toISOString() : undefined,
  });
  return row.success ? row.data : null;
}

/** Every role in the page's tables, and how many rows couldn't be read. */
function readTables(markdown: string, now: Date): { rows: Row[]; unreadable: number } {
  const rows: Row[] = [];
  let unreadable = 0;
  let headings: string[] = [];
  for (const line of markdown.split("\n").map((l) => l.trim())) {
    if (!line.startsWith("|") || /^[-:| ]+$/.test(line)) continue;
    const cells = cellsOf(line);
    if (cells.includes("Company") && cells.includes("Posting")) {
      headings = cells;
      continue;
    }
    const row = cells.length === headings.length ? readRow((h) => cells[headings.indexOf(h)] ?? "", now) : null;
    if (row) rows.push(row);
    else unreadable += 1;
  }
  return { rows, unreadable };
}

function normalizeRow(raw: unknown): RecordNormalizeResult {
  const parsed = RowSchema.safeParse(raw);
  if (!parsed.success) return { ok: false, error: "not a speedyapply row" };
  const row = parsed.data;
  const result = NormalizedListingSchema.safeParse({
    source: SOURCE_ID,
    // The rows carry no id; the employer's own link is what stays the same.
    sourceUid: createHash("sha256").update(canonicalizeUrl(row.url)).digest("hex"),
    track: trackOf(row.title, "FULL_TIME"),
    company: row.company,
    title: row.title,
    url: row.url,
    locations: row.locations,
    remote: row.locations.some((l) => /\bremote\b/i.test(l)),
    postedAt: row.postedAt ? new Date(row.postedAt) : undefined,
    active: true,
    raw,
  });
  if (result.success) return { ok: true, listing: result.data };
  return { ok: false, error: result.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
}

export const speedyapplyAdapter: SourceAdapter = {
  id: SOURCE_ID,
  displayName: "speedyapply (New Grad)",
  normalizeRecord: normalizeRow,

  async fetch(ctx: FetchContext): Promise<AdapterResult> {
    const response = await ctx.fetch(LIST_URL, { headers: { "User-Agent": ctx.userAgent } });
    if (!response.ok) throw new Error(`speedyapply: GET ${LIST_URL} failed with HTTP ${response.status}`);
    const markdown = await response.text();
    await ctx.saveRaw?.(markdown);

    const { rows, unreadable } = readTables(markdown, ctx.now);
    // An empty page would mark every listing only this source has as closed.
    if (rows.length === 0) throw new Error("speedyapply: no job rows found — page structure changed");

    // A role in several offices has a row for each, all with the same link.
    const roles = new Map<string, Row>();
    for (const row of rows) {
      if (!isSoftwareTitle(row.title) || isInternshipForAnotherTerm(row.title)) continue;
      const link = canonicalizeUrl(row.url);
      const same = roles.get(link);
      if (same) same.locations = [...new Set([...same.locations, ...row.locations])];
      else roles.set(link, row);
    }

    const listings: NormalizedListing[] = [];
    let skipped = 0;
    for (const row of roles.values()) {
      const result = normalizeRow(row);
      if (result.ok) listings.push(result.listing);
      else skipped += 1;
    }
    if (skipped > 0) ctx.log(`skipped ${skipped} row(s) failing validation`);
    if (unreadable > 0) ctx.log(`${unreadable} row(s) couldn't be read, so nothing is marked closed this time`);
    return {
      listings,
      rawPayload: markdown,
      // An unreadable row could be any role we know: count them all as seen.
      ...(unreadable > 0 ? { unverified: [""] } : {}),
    };
  },
};
