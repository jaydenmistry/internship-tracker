import { prisma } from "@/lib/db";
import { dropApplicationIfEmpty, holdsUserContent, USER_CONTENT_SELECT } from "@/lib/applications/keep";
import type { AppStatus } from "@/generated/prisma/enums";
import { recordStatus } from "@/lib/applications/commit";
import { TRACKER_STATUSES } from "@/lib/applications/statuses";
import { primaryLocation } from "@/lib/listings/location";
import { normalizeCompany } from "@/lib/ingestion/normalize";
import { loadContactCountsByCompany } from "@/lib/networking/contacts";
import type { Track } from "@/lib/tracks";

/**
 * Read/write model for the tracker views (kanban/list + dashboard).
 *
 * Works by APPLICATION id, not listing id, because manual applications (roles
 * found outside the sources) have no listing. Rows with status NOT_APPLIED are
 * excluded everywhere here: they exist only to hold notes written before
 * applying (see lib/listings/mutations.ts) and aren't applications yet.
 */

export { TRACKER_STATUSES, type TrackerStatus } from "@/lib/applications/statuses";

/** Statuses that mean the application was submitted. */
const SUBMITTED: ReadonlySet<AppStatus> = new Set<AppStatus>([
  "APPLIED",
  "OA",
  "PHONE_SCREEN",
  "INTERVIEW",
  "OFFER",
  "REJECTED",
]);

/** Statuses that mean the employer responded. A rejection is a response. */
const RESPONDED: ReadonlySet<AppStatus> = new Set<AppStatus>([
  "OA",
  "PHONE_SCREEN",
  "INTERVIEW",
  "OFFER",
  "REJECTED",
]);

export interface TrackerApplication {
  id: string;
  track: Track;
  listingId: string | null;
  /** From the linked listing when present, else what the user typed. */
  company: string;
  role: string;
  location: string | null;
  status: AppStatus;
  appliedAt: string | null;
  updatedAt: string;
  /** When the status last changed. */
  lastEventAt: string | null;
  notes: string | null;
  url: string | null;
  requisitionId: string | null;
  /** Listing context — null for manual applications. */
  score: number | null;
  rank: number | null;
  likelyClosed: boolean;
  /** Contacts at this application's company (by normalized name, so manual
   *  applications match too). */
  contactCount: number;
  /** The normalized company name the count was keyed on; null when zero.
   *  The badge links /network?companyKey= with it, so the page shows exactly
   *  the people counted — not a text search on the display name. */
  contactCompanyKey: string | null;
  /** Who referred you for this application, if anyone. */
  referredBy: { id: string; name: string } | null;
  /** A cover letter has been saved for this application. */
  hasCoverLetter: boolean;
}

/** One track's applications, or everything (the CSV export). */
export async function loadTrackerApplications(track?: Track): Promise<TrackerApplication[]> {
  const apps = await prisma.application.findMany({
    where: { status: { not: "NOT_APPLIED" }, track },
    include: {
      listing: {
        select: {
          title: true,
          url: true,
          locations: true,
          remote: true,
          finalScore: true,
          rank: true,
          likelyClosed: true,
          company: { select: { name: true, normalizedName: true } },
        },
      },
      events: { orderBy: { occurredAt: "desc" }, take: 1, select: { occurredAt: true } },
      referredBy: { select: { id: true, name: true } },
      coverLetter: { select: { id: true } },
    },
    orderBy: { updatedAt: "desc" },
  });
  const contactCounts = await loadContactCountsByCompany();
  const companyKey = (a: (typeof apps)[number]) =>
    a.listing?.company.normalizedName ?? (a.companyName ? normalizeCompany(a.companyName) : null);

  return apps.map((a) => {
    const key = companyKey(a);
    const contactCount = (key && contactCounts.get(key)) || 0;
    return {
    id: a.id,
    track: a.track,
    listingId: a.listingId,
    company: a.listing?.company.name ?? a.companyName ?? "(unknown company)",
    role: a.listing?.title ?? a.roleTitle ?? "(unknown role)",
    location: a.listing
      ? primaryLocation(a.listing.locations, a.listing.remote)
      : (a.location ?? null),
    status: a.status,
    appliedAt: a.appliedAt?.toISOString() ?? null,
    updatedAt: a.updatedAt.toISOString(),
    lastEventAt: a.events[0]?.occurredAt.toISOString() ?? null,
    notes: a.notes,
    url: a.applyUrl ?? a.listing?.url ?? null,
    requisitionId: a.requisitionId,
    score: a.listing?.finalScore ?? null,
    rank: a.listing?.rank ?? null,
    likelyClosed: a.listing?.likelyClosed ?? false,
    contactCount,
    contactCompanyKey: contactCount > 0 ? key : null,
    referredBy: a.referredBy,
    hasCoverLetter: a.coverLetter !== null,
    };
  });
}

export interface DashboardStats {
  /** Current count per pipeline stage (every tracker status, zeros included). */
  byStage: Record<(typeof TRACKER_STATUSES)[number], number>;
  total: number;
  submitted: number;
  responded: number;
  /** responded / submitted, 0–1; null when nothing has been submitted yet. */
  responseRate: number | null;
  /** Shown verbatim in the UI so the number is never ambiguous. */
  definition: string;
}

export const RESPONSE_RATE_DEFINITION =
  "Response rate = applications that ever reached OA, phone screen, interview, offer or rejection, " +
  "divided by applications that were ever submitted. Uses status history, so an application that went " +
  "OA → Rejected counts as a response. Skipped and not-yet-applied entries are excluded.";

/**
 * Pure: derives dashboard numbers from applications and their full status
 * history. Kept separate from the query so it can be unit-tested directly.
 */
export function computeDashboard(
  apps: Array<{ status: AppStatus; appliedAt: Date | string | null; history: AppStatus[] }>,
): DashboardStats {
  const byStage = Object.fromEntries(TRACKER_STATUSES.map((s) => [s, 0])) as DashboardStats["byStage"];
  let total = 0;
  let submitted = 0;
  let responded = 0;

  for (const a of apps) {
    if (a.status === "NOT_APPLIED") continue;
    total += 1;
    if (a.status in byStage) byStage[a.status as keyof typeof byStage] += 1;

    const everHad = (set: ReadonlySet<AppStatus>) =>
      set.has(a.status) || a.history.some((s) => set.has(s));
    const wasSubmitted = a.appliedAt !== null || everHad(SUBMITTED);
    if (!wasSubmitted) continue;
    submitted += 1;
    if (everHad(RESPONDED)) responded += 1;
  }

  return {
    byStage,
    total,
    submitted,
    responded,
    responseRate: submitted > 0 ? responded / submitted : null,
    definition: RESPONSE_RATE_DEFINITION,
  };
}

export async function loadDashboardStats(track?: Track): Promise<DashboardStats> {
  const apps = await prisma.application.findMany({
    where: { track },
    select: { status: true, appliedAt: true, events: { select: { toStatus: true } } },
  });
  return computeDashboard(
    apps.map((a) => ({
      status: a.status,
      appliedAt: a.appliedAt,
      history: a.events.map((e) => e.toStatus),
    })),
  );
}

/**
 * Status change by application id — works for manual applications too.
 *
 * Mirrors setListingStatus in lib/listings/mutations.ts so both entry points
 * keep one invariant: a NOT_APPLIED row exists only to hold notes or a cover
 * letter. Setting NOT_APPLIED on an application with neither removes it;
 * otherwise the row stays so they are never lost.
 */
export async function setApplicationStatus(
  applicationId: string,
  status: AppStatus,
  opts: { now?: Date; note?: string } = {},
): Promise<{ removed: boolean }> {
  const app = await prisma.application.findUnique({
    where: { id: applicationId },
    select: { id: true, ...USER_CONTENT_SELECT },
  });
  if (!app) throw new Error(`no such application: ${applicationId}`);

  if (status === "NOT_APPLIED" && !holdsUserContent(app) && (await dropApplicationIfEmpty(applicationId))) {
    return { removed: true };
  }
  await recordStatus(applicationId, status, { occurredAt: opts.now ?? new Date(), note: opts.note });
  return { removed: false };
}

/**
 * Puts an application you typed in by hand on the other side. One tied to a
 * listing is always on its listing's side, so there is nothing to move.
 */
export async function moveApplication(applicationId: string, track: Track): Promise<void> {
  const { count } = await prisma.application.updateMany({
    where: { id: applicationId, listingId: null },
    data: { track },
  });
  if (count === 0) throw new Error("it belongs to a listing, or it's gone");
}

/** Clearing the notes on a notes-only (NOT_APPLIED) row removes the row. */
export async function setApplicationNotes(
  applicationId: string,
  notes: string,
): Promise<{ removed: boolean }> {
  const trimmed = notes.trim() === "" ? null : notes;
  const app = await prisma.application.findUnique({
    where: { id: applicationId },
    select: { status: true },
  });
  if (!app) throw new Error(`no such application: ${applicationId}`);

  if (trimmed === null && app.status === "NOT_APPLIED" && (await dropApplicationIfEmpty(applicationId, { ignoreNotes: true, requireStatus: "NOT_APPLIED" }))) {
    return { removed: true };
  }
  await prisma.application.update({ where: { id: applicationId }, data: { notes: trimmed } });
  return { removed: false };
}
