"use server";

import { z } from "zod";
import { refresh } from "next/cache";
import { AppStatus } from "@/generated/prisma/enums";
import { NOTES_MAX } from "./row-actions";
import { viewFromQuery, viewToQuery } from "./table-state";
import { loadListingDetail, type ListingDetail } from "@/lib/listings/detail";
import { splitMerge } from "@/lib/ingestion/split";
import { assessListingNow } from "@/lib/listings/assess";
import {
  setListingDismissed,
  setListingNotes,
  setListingApplyUrl,
  setListingQueued,
  setListingSaved,
  setListingStatus,
} from "@/lib/listings/mutations";
import { requireSession } from "@/lib/auth-guard";
import { refreshStatus, startRefresh, type RefreshStatus } from "@/lib/worker-client";
import { aftermathOf, type StatusAftermath } from "@/lib/applications/progress";
import { TRACKS } from "@/lib/tracks";
import {
  deleteView,
  saveView,
  setDefaultView,
  VIEW_NAME_MAX,
  VIEW_QUERY_MAX,
  ViewLimitError,
  type SavedView,
} from "@/lib/listings/views";

/**
 * Row actions from the main table.
 *
 * A Server Action is a public POST endpoint, so every payload is untrusted and
 * validated with Zod first. Nothing here throws across the boundary: the table
 * updates optimistically on key press and needs a plain `ok: false` to revert
 * the row, not an exception that blanks the view.
 *
 * These intentionally do NOT revalidate the page. The table's payload is the
 * whole open catalog; re-fetching it after every `a`/`s`/`d` keystroke
 * would be far slower than the optimistic patch the client already holds, and
 * `/` is dynamic, so the next navigation reads fresh rows anyway.
 */

export type ActionResult<T = unknown> =
  | ({ ok: true } & (T extends object ? T : object))
  | { ok: false; message: string };

const listingIdSchema = z.string().min(1).max(100);

const statusSchema = z.object({
  listingId: listingIdSchema,
  status: z.enum(AppStatus),
});

const detailSchema = z.object({ listingId: listingIdSchema });

const notesSchema = z.object({
  listingId: listingIdSchema,
  notes: z.string().max(NOTES_MAX),
});

const flagSchema = z.object({
  listingId: listingIdSchema,
  value: z.boolean(),
});

const applyLinkSchema = z.object({
  listingId: listingIdSchema,
  url: z.string().min(1).max(2000),
});

const splitSchema = z.object({
  listingId: listingIdSchema,
  source: z.string().min(1).max(100),
  sourceUid: z.string().min(1).max(500),
});

function invalid(error: z.ZodError): { ok: false; message: string } {
  const issue = error.issues[0];
  return {
    ok: false,
    message: issue ? `${issue.path.join(".") || "payload"}: ${issue.message}` : "invalid payload",
  };
}

function failed(verb: string, err: unknown): { ok: false; message: string } {
  return {
    ok: false,
    message: `${verb} failed: ${err instanceof Error ? err.message : String(err)}`,
  };
}

export async function setStatusAction(
  payload: unknown,
): Promise<ActionResult<{ status: AppStatus | null } & StatusAftermath>> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not the catalog.
  await requireSession();
  const parsed = statusSchema.safeParse(payload);
  if (!parsed.success) return invalid(parsed.error);

  try {
    // NOT_APPLIED comes back as `null` (row removed) or "NOT_APPLIED" (row kept
    // because it holds notes). The table treats both as "not applied".
    const { status } = await setListingStatus(parsed.data.listingId, parsed.data.status);
    // Totals, streak, the week's goal and any new badge, for the celebration.
    return { ok: true, status, ...(await aftermathOf(parsed.data.status, { listingId: parsed.data.listingId })) };
  } catch (err) {
    return failed("Status change", err);
  }
}

export async function setSavedAction(payload: unknown): Promise<ActionResult> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not the catalog.
  await requireSession();
  const parsed = flagSchema.safeParse(payload);
  if (!parsed.success) return invalid(parsed.error);

  try {
    await setListingSaved(parsed.data.listingId, parsed.data.value);
    return { ok: true };
  } catch (err) {
    return failed("Save", err);
  }
}

export async function setQueuedAction(payload: unknown): Promise<ActionResult> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not the catalog.
  await requireSession();
  const parsed = flagSchema.safeParse(payload);
  if (!parsed.success) return invalid(parsed.error);

  try {
    await setListingQueued(parsed.data.listingId, parsed.data.value);
    return { ok: true };
  } catch (err) {
    return failed("Queueing", err);
  }
}

export async function setDismissedAction(payload: unknown): Promise<ActionResult> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not the catalog.
  await requireSession();
  const parsed = flagSchema.safeParse(payload);
  if (!parsed.success) return invalid(parsed.error);

  try {
    await setListingDismissed(parsed.data.listingId, parsed.data.value);
    return { ok: true };
  } catch (err) {
    return failed("Dismiss", err);
  }
}

/**
 * The detail panel's on-demand read. Returns the panel's read model only —
 * `loadListingDetail` already shapes it to what the panel renders.
 */
export async function loadDetailAction(
  payload: unknown,
): Promise<ActionResult<{ detail: ListingDetail | null }>> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not the catalog.
  await requireSession();
  const parsed = detailSchema.safeParse(payload);
  if (!parsed.success) return invalid(parsed.error);

  try {
    return { ok: true, detail: await loadListingDetail(parsed.data.listingId) };
  } catch (err) {
    return failed("Loading the listing", err);
  }
}

export async function setNotesAction(payload: unknown): Promise<ActionResult> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not the catalog.
  await requireSession();
  const parsed = notesSchema.safeParse(payload);
  if (!parsed.success) return invalid(parsed.error);

  try {
    await setListingNotes(parsed.data.listingId, parsed.data.notes);
    return { ok: true };
  } catch (err) {
    return failed("Saving notes", err);
  }
}

/**
 * The employer's link for a jobright-only listing, pasted from the detail
 * panel. Refreshes, so the row's Apply (and `o`) pick it up straight away.
 */
export async function setApplyLinkAction(payload: unknown): Promise<ActionResult<{ url: string }>> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not the catalog.
  await requireSession();
  const parsed = applyLinkSchema.safeParse(payload);
  if (!parsed.success) return invalid(parsed.error);

  let result: Awaited<ReturnType<typeof setListingApplyUrl>>;
  try {
    result = await setListingApplyUrl(parsed.data.listingId, parsed.data.url);
  } catch (err) {
    return failed("Saving the link", err);
  }
  if (!result.ok) return result;
  refresh();
  return { ok: true, url: result.url };
}

/**
 * Splits one merged-in source record back out into its own listing.
 *
 * Unlike the row toggles above this one DOES refresh: it creates a row and
 * removes an entry, and a wrong merge hides a real listing — the table has to
 * show the recovered listing immediately, not on the next navigation.
 * `refresh()` (Next 16) re-runs the page's Server Component from inside the
 * action, so one round trip covers both.
 */
export async function splitMergeAction(
  payload: unknown,
): Promise<ActionResult<{ listingId: string; alreadySplit: boolean; label: string }>> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not the catalog.
  await requireSession();
  const parsed = splitSchema.safeParse(payload);
  if (!parsed.success) return invalid(parsed.error);

  let result: Awaited<ReturnType<typeof splitMerge>>;
  try {
    result = await splitMerge(parsed.data);
  } catch (err) {
    return failed("Split", err);
  }
  if (!result.ok) return { ok: false, message: result.message };

  if (!result.alreadySplit) refresh();
  return {
    ok: true,
    listingId: result.listingId,
    alreadySplit: result.alreadySplit,
    label: `${result.company} — ${result.title}`,
  };
}

/**
 * "Run Claude assessment" in the detail panel: one listing, whatever its
 * score — fetching its posting first if it has no text. Costs at most one
 * Claude call (none when this exact text was assessed before). Refreshes the
 * page on success, since the score and possibly the ranks moved.
 */
export async function assessListingAction(
  payload: unknown,
): Promise<ActionResult<{ adjustment: number; ruleScore: number; finalScore: number; cached: boolean; fetched: boolean }>> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not a Claude call.
  await requireSession();
  const parsed = detailSchema.safeParse(payload);
  if (!parsed.success) return invalid(parsed.error);

  let result: Awaited<ReturnType<typeof assessListingNow>>;
  try {
    result = await assessListingNow(parsed.data.listingId);
  } catch (err) {
    return failed("The assessment", err);
  }
  if (!result.ok) {
    // Fetched text or a fresh rule score still belongs in the table.
    if (result.changed) refresh();
    return { ok: false, message: result.message };
  }

  refresh();
  return {
    ok: true,
    adjustment: result.adjustment,
    ruleScore: result.ruleScore,
    finalScore: result.finalScore,
    cached: result.cached,
    fetched: result.fetched,
  };
}

// ---------------------------------------------------------------------------
// Saved views (filters + sort, stored as the table's URL query)
// ---------------------------------------------------------------------------

const viewIdSchema = z.string().min(1).max(100);
const trackSchema = z.enum(TRACKS);

const saveViewSchema = z.object({
  track: trackSchema,
  name: z.string().trim().min(1, "give the view a name").max(VIEW_NAME_MAX),
  query: z.string().max(VIEW_QUERY_MAX),
  isDefault: z.boolean(),
});

const deleteViewSchema = z.object({ track: trackSchema, id: viewIdSchema });

const defaultViewSchema = z.object({ track: trackSchema, id: viewIdSchema.nullable() });

type ViewsResult = ActionResult<{ views: SavedView[] }>;

export async function saveViewAction(payload: unknown): Promise<ViewsResult> {
  await requireSession();
  const parsed = saveViewSchema.safeParse(payload);
  if (!parsed.success) return invalid(parsed.error);
  try {
    // Stored canonical, so the menu's "is this the current view" match holds
    // and nothing the parser would drop is ever persisted.
    const query = viewToQuery(viewFromQuery(parsed.data.query));
    return { ok: true, views: await saveView({ ...parsed.data, query }) };
  } catch (err) {
    if (err instanceof ViewLimitError) return { ok: false, message: err.message };
    return failed("Saving the view", err);
  }
}

export async function deleteViewAction(payload: unknown): Promise<ViewsResult> {
  await requireSession();
  const parsed = deleteViewSchema.safeParse(payload);
  if (!parsed.success) return invalid(parsed.error);
  try {
    return { ok: true, views: await deleteView(parsed.data.track, parsed.data.id) };
  } catch (err) {
    return failed("Deleting the view", err);
  }
}

export async function setDefaultViewAction(payload: unknown): Promise<ViewsResult> {
  await requireSession();
  const parsed = defaultViewSchema.safeParse(payload);
  if (!parsed.success) return invalid(parsed.error);
  try {
    return { ok: true, views: await setDefaultView(parsed.data.track, parsed.data.id) };
  } catch (err) {
    return failed("Changing the default view", err);
  }
}

/** The worker isn't reachable: in development, or while it restarts. */
function workerDown(err: unknown): { ok: false; message: string } {
  const detail = err instanceof Error ? err.message : String(err);
  return { ok: false, message: `Couldn't reach the worker (${detail}). Is it running?` };
}

/**
 * "Refresh now": ask the worker to run a full cycle. It answers at once and
 * runs in the background; the client polls `refreshStatusAction`.
 */
export async function startRefreshAction(): Promise<ActionResult<{ already: boolean }>> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not the catalog.
  await requireSession();
  try {
    return { ok: true, already: (await startRefresh()) === "already" };
  } catch (err) {
    return workerDown(err);
  }
}

export async function refreshStatusAction(): Promise<ActionResult<{ status: RefreshStatus }>> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not the catalog.
  await requireSession();
  try {
    // No refresh() here: the client reloads the table once, when it sees the
    // cycle finish, rather than on every poll.
    return { ok: true, status: await refreshStatus() };
  } catch (err) {
    return workerDown(err);
  }
}
