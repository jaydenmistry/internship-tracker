import type { Metadata } from "next";
import { cookies } from "next/headers";
import { countClosedListings, loadListingRows } from "@/lib/listings/query";
import { loadSavedViews } from "@/lib/listings/views";
import FreshOnBack from "@/components/FreshOnBack";
import TrackOnScreen from "@/components/TrackOnScreen";
import { loadTrack } from "@/lib/track-setting";
import ListingsTable from "./listings/ListingsTable";
import { layoutCookie, parseLayout } from "./listings/table-layout";
import { VIEW_QUERY_KEYS, viewFromQuery } from "./listings/table-state";

/**
 * The ranked listings table — the app's primary view, for one track at a time.
 *
 * Every open listing on that track (a few thousand lean rows) is loaded once
 * here and handed to the client, which sorts and filters it in memory: every
 * interaction is then a local array pass instead of a round trip. The rows are
 * deliberately thin — anything only the detail panel needs is fetched per row
 * on demand — and closed postings, most of the catalog, come only when the
 * view asks for them.
 *
 * Filters and sort live in the URL query, so a reload or a bookmark keeps
 * them. A bare `/` opens the track's saved view marked as default, if there is
 * one. Column order, widths and visibility come from a cookie, so the first
 * paint is already the user's layout.
 */
export const dynamic = "force-dynamic";

export async function generateMetadata(): Promise<Metadata> {
  return (await loadTrack()) === "FULL_TIME" ? { title: "Full-time · Internship Tracker" } : {};
}

export default async function Home({ searchParams }: PageProps<"/">) {
  const track = await loadTrack();
  const [views, params, jar] = await Promise.all([loadSavedViews(track), searchParams, cookies()]);

  // Only parameters the table understands count: a stray `?utm_source=` must
  // not stop the default view from opening.
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (!VIEW_QUERY_KEYS.has(key)) continue;
    for (const v of Array.isArray(value) ? value : [value]) if (v !== undefined) query.append(key, v);
  }
  const initialQuery = query.size > 0 ? query.toString() : (views.find((v) => v.isDefault)?.query ?? "");

  const includeClosed = viewFromQuery(initialQuery).filter.showClosed;
  const [rows, closedCount] = await Promise.all([
    loadListingRows({ track, includeClosed }),
    countClosedListings(track),
  ]);

  // "Now" is fixed on the server so the first paint and hydration agree on
  // every relative date; the client takes over the clock after mount.
  return (
    <>
      <TrackOnScreen track={track} />
      <FreshOnBack />
      <ListingsTable
        key={track}
        track={track}
        rows={rows}
        closedLoaded={includeClosed}
        closedCount={closedCount}
        nowIso={new Date().toISOString()}
        initialQuery={initialQuery}
        views={views}
        initialLayout={parseLayout(jar.get(layoutCookie(track))?.value, track)}
      />
    </>
  );
}
