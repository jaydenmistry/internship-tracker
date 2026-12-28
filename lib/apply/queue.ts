import { prisma } from "@/lib/db";
import { extractRequisitionId, isJobrightUrl, normalizeCompany, normalizeTitle } from "@/lib/ingestion/normalize";
import { primaryLocation } from "@/lib/listings/location";
import type { Track } from "@/lib/tracks";
import { compareQueued, warningsFor, type PastApplication } from "./queue-order";

/** One role waiting on /queue, with all it takes to apply without leaving the page. */
export interface QueueItem {
  id: string;
  company: string;
  faangPlus: boolean;
  title: string;
  location: string;
  url: string;
  /** The link is jobright's page, which only shows the employer's once you sign in there. */
  onJobright: boolean;
  deadline: string | null;
  score: number | null;
  payHourly: number | null;
  /** What Claude said about it, if it read the posting. */
  rationale: string | null;
  postingText: string | null;
  hasCoverLetter: boolean;
  saved: boolean;
  dismissed: boolean;
  /** Worth knowing before applying: "You applied to 3 roles here in the last 30 days." */
  warnings: string[];
}

/**
 * The roles queued on one side and not applied to yet, soonest deadline first.
 * Applying doesn't take a role off by itself: it just stops qualifying, so
 * undoing the application brings it back.
 */
export async function loadQueue(track: Track, opts: { now?: Date } = {}): Promise<QueueItem[]> {
  const now = opts.now ?? new Date();
  const listings = await prisma.listing.findMany({
    where: {
      track,
      queuedAt: { not: null },
      dismissed: false,
      OR: [{ application: null }, { application: { status: "NOT_APPLIED" } }],
    },
    select: {
      id: true,
      title: true,
      normalizedTitle: true,
      locations: true,
      remote: true,
      url: true,
      requisitionId: true,
      deadline: true,
      queuedAt: true,
      finalScore: true,
      payHourly: true,
      postingText: true,
      postingTextHash: true,
      likelyClosed: true,
      saved: true,
      dismissed: true,
      company: { select: { name: true, faangPlus: true } },
      assessments: { select: { textHash: true, rationale: true } },
      application: { select: { coverLetter: { select: { id: true } } } },
    },
  });
  if (listings.length === 0) return [];

  const past: PastApplication[] = (
    await prisma.application.findMany({
      where: { status: { notIn: ["NOT_APPLIED", "SKIPPED"] } },
      select: {
        companyName: true,
        roleTitle: true,
        requisitionId: true,
        applyUrl: true,
        appliedAt: true,
        listing: { select: { normalizedTitle: true, requisitionId: true, company: { select: { name: true } } } },
      },
    })
  ).map((a) => ({
    company: normalizeCompany(a.listing?.company.name ?? a.companyName ?? ""),
    title: a.listing?.normalizedTitle ?? normalizeTitle(a.roleTitle ?? ""),
    // One typed in by hand often has only the link.
    requisitionId: a.listing?.requisitionId ?? a.requisitionId ?? (a.applyUrl ? extractRequisitionId(a.applyUrl) : null),
    appliedAt: a.appliedAt,
  }));

  return listings
    .toSorted((a, b) => compareQueued(a, b))
    .map((l) => ({
      id: l.id,
      company: l.company.name,
      faangPlus: l.company.faangPlus,
      title: l.title,
      location: primaryLocation(l.locations, l.remote),
      url: l.url,
      onJobright: isJobrightUrl(l.url),
      deadline: l.deadline?.toISOString() ?? null,
      score: l.finalScore,
      payHourly: l.payHourly,
      rationale: l.assessments.find((a) => a.textHash === l.postingTextHash)?.rationale ?? null,
      postingText: l.postingText,
      hasCoverLetter: Boolean(l.application?.coverLetter),
      saved: l.saved,
      dismissed: l.dismissed,
      warnings: warningsFor(
        {
          company: normalizeCompany(l.company.name),
          title: l.normalizedTitle,
          requisitionId: l.requisitionId,
          likelyClosed: l.likelyClosed,
        },
        past,
        now,
      ),
    }));
}
