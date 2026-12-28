import { prisma } from "@/lib/db";
import { SiteRefusedError, type SourceAdapter } from "@/lib/ingestion/adapters/types";
import type { DetailContext } from "@/lib/ingestion/detail/index";
import { isSoftwareTitle } from "@/lib/ingestion/new-grad";

/**
 * Roles from a source that only shows its newest postings (intern-list has room
 * for 50, and 80 new ones a day). Dropping off that page says nothing about the
 * role, so each one's own page is asked every few days, and it stays open until
 * that says it has closed.
 *
 * jobright answers a few dozen of these at a time and then asks for a security
 * check instead. So a run asks slowly, few enough to stay clear of that, stops at
 * once if it comes anyway, and starts with the roles that matter most.
 */

const DAY_MS = 24 * 60 * 60 * 1000;
/** Company ratings run from 1, the best, to 5. */
const UNRATED_TIER = 4;

/** How long a page's answer holds. */
const RECHECK_DAYS = 5;
/** With no answer for this long, a role counts as gone: its page is broken, or it's ruled out and nobody asks. */
export const GONE_AFTER_DAYS = 12;
/** Roles already marked closed are asked about too, this far back: most were only pushed off the list. */
const LOOK_BACK_DAYS = 30;
const PAUSE_MS = 5000;
const MAX_CHECKS_PER_RUN = 20;
/** Pages in a row that wouldn't say, before the rest wait for the next run. */
const MAX_UNANSWERED = 5;

/** Asks the pages that are due, and records what they say. Runs before the likely-closed pass, which goes by it. */
export async function recheckPostings(
  adapters: readonly SourceAdapter[],
  now: Date,
  ctx: DetailContext,
  log: (m: string) => void,
): Promise<void> {
  for (const adapter of adapters) if (adapter.stillOpen) await recheckSource(adapter, adapter.stillOpen, now, ctx, log);
}

async function recheckSource(
  adapter: SourceAdapter,
  stillOpen: NonNullable<SourceAdapter["stillOpen"]>,
  now: Date,
  ctx: DetailContext,
  log: (m: string) => void,
): Promise<void> {
  const rows = await prisma.listingSource.findMany({
    where: {
      source: adapter.id,
      active: true,
      lastSeen: {
        lt: new Date(now.getTime() - RECHECK_DAYS * DAY_MS),
        gte: new Date(now.getTime() - LOOK_BACK_DAYS * DAY_MS),
      },
      listing: {
        dismissed: false,
        OR: [{ disqualified: false }, { likelyClosed: true }],
        // Another list that still has it settles the matter.
        sources: { none: { source: { not: adapter.id }, active: true, lastSeen: { gte: now } } },
      },
    },
    select: {
      id: true,
      url: true,
      listingId: true,
      listing: {
        select: { title: true, likelyClosed: true, disqualifyReasons: true, company: { select: { sweTier: true } } },
      },
    },
    orderBy: { lastSeen: "desc" },
  });
  // Being closed is a reason in itself; a second one means it's ruled out anyway.
  const worthAsking = rows.filter((r) => !r.listing.likelyClosed || r.listing.disqualifyReasons.length <= 1);
  // Software roles at the best-rated companies first, and the freshest of those.
  // Not by score: a closed role's is zero.
  const importance = ({ listing }: (typeof rows)[number]) =>
    (isSoftwareTitle(listing.title) ? 0 : 10) + (listing.company.sweTier ?? UNRATED_TIER);
  const due = worthAsking.toSorted((a, b) => importance(a) - importance(b)).slice(0, MAX_CHECKS_PER_RUN);
  if (due.length === 0) return;

  const counts = { open: 0, back: 0, closed: 0, unclear: 0 };
  let unanswered = 0;
  let why = "";
  for (const [i, row] of due.entries()) {
    if (i > 0) await ctx.sleep(PAUSE_MS);
    let open: boolean | null = null;
    try {
      open = await stillOpen(row.url, ctx);
    } catch (err) {
      why = `: ${err instanceof Error ? err.message : String(err)}`;
      if (err instanceof SiteRefusedError) {
        counts.unclear += 1;
        break;
      }
    }
    if (open === null) {
      counts.unclear += 1;
      unanswered += 1;
      if (unanswered >= MAX_UNANSWERED) break;
      continue;
    }
    unanswered = 0;
    if (!open) {
      counts.closed += 1;
      await prisma.listingSource.update({ where: { id: row.id }, data: { active: false } });
      continue;
    }
    counts.open += 1;
    if (row.listing.likelyClosed) counts.back += 1;
    await prisma.$transaction([
      prisma.listingSource.update({ where: { id: row.id }, data: { lastSeen: now } }),
      prisma.listing.update({
        where: { id: row.listingId },
        data: { lastSeen: now, ...(row.listing.likelyClosed ? { likelyClosed: false, scoringConfigHash: null } : {}) },
      }),
    ]);
  }
  log(
    `[${adapter.id}] asked ${counts.open + counts.closed + counts.unclear} of ${worthAsking.length} page(s): ` +
      `${counts.open} still open (${counts.back} had been marked closed), ${counts.closed} closed, ${counts.unclear} unclear${why}`,
  );
}
