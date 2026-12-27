"use server";

import { z } from "zod";
import { AppStatus } from "@/generated/prisma/enums";
import { prisma } from "@/lib/db";
import { matchRows, parseImportText } from "@/lib/applications/import";
import { commitImport, loadMatchableListings } from "@/lib/applications/commit";
import { toReviewRows } from "./state";
import type { AnalyzeResult, CommitResult, SearchResult } from "./types";
import { requireSession } from "@/lib/auth-guard";
import { TRACKS } from "@/lib/tracks";

/**
 * Server boundary for the import flow.
 *
 * A Server Action is a public POST endpoint, so every payload here is untrusted
 * and validated with Zod before it reaches the database. The listing catalog is loaded and matched here so it never ships to the browser.
 */

const MAX_TEXT = 200_000; // ~2k pasted lines; well under the 1MB action body cap.

const textSchema = z
  .string()
  .max(MAX_TEXT, `paste is too large (max ${MAX_TEXT} characters)`);

/** `side` is the one the page was opened on: another tab may have switched since. */
export async function analyzeImport(rawText: unknown, side: unknown): Promise<AnalyzeResult> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not the catalog.
  await requireSession();
  const parsedInput = textSchema.safeParse(rawText);
  if (!parsedInput.success) {
    return { ok: false, message: parsedInput.error.issues[0]?.message ?? "invalid input" };
  }

  const track = z.enum(TRACKS).safeParse(side);
  if (!track.success) return { ok: false, message: "Reload the page and try again." };

  const { rows, errors } = parseImportText(parsedInput.data);
  if (rows.length === 0 && errors.length === 0) {
    return { ok: false, message: "Nothing to import — no rows found in that text." };
  }

  try {
    // A row says which side it belongs to only in a file this app exported.
    const placed = rows.map((row) => ({ ...row, track: row.track ?? track.data }));
    return { ok: true, rows: toReviewRows(matchRows(placed, await loadMatchableListings())), issues: errors };
  } catch (err) {
    return {
      ok: false,
      message: `Could not load the listing catalog: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }
}

const commitRowSchema = z.object({
  lineNumber: z.number().int().min(1).max(1_000_000),
  company: z.string().min(1).max(300),
  role: z.string().min(1).max(500),
  location: z.string().max(300).optional(),
  requisitionId: z.string().max(200).optional(),
  // Rejecting anything but http(s) here keeps `javascript:` out of the database
  // and out of the hrefs the application views will later render.
  url: z.string().max(2000).regex(/^https?:\/\//i, "url must be http(s)").optional(),
  // What the row itself says, which wins over the choice made for all of them.
  status: z.enum(AppStatus).optional(),
  appliedAt: z.iso.datetime().optional(),
  track: z.enum(TRACKS).optional(),
  notes: z.string().max(20_000).optional(),
  listingId: z.string().min(1).max(100).nullable(),
});

const commitSchema = z.object({
  rows: z.array(commitRowSchema).min(1, "nothing selected").max(2000),
  status: z.enum(AppStatus).default(AppStatus.APPLIED),
});

export async function commitImportRows(payload: unknown): Promise<CommitResult> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not the catalog.
  await requireSession();
  const parsed = commitSchema.safeParse(payload);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      ok: false,
      message: issue ? `${issue.path.join(".") || "payload"}: ${issue.message}` : "invalid payload",
    };
  }

  const decisions = parsed.data.rows.map(({ listingId, ...row }) => ({
    row,
    listingId,
    status: parsed.data.status,
  }));

  try {
    return { ok: true, summary: await commitImport(decisions) };
  } catch (err) {
    return {
      ok: false,
      message: `Import failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

const searchSchema = z.object({ query: z.string().min(2).max(120), track: z.enum(TRACKS) });

/**
 * Catalog search for correcting a bad match by hand, on the side the row is
 * on. Filtered in Postgres and capped at 12 hits — the full catalog must never
 * reach the client.
 */
export async function searchCatalog(payload: unknown): Promise<SearchResult> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not the catalog.
  await requireSession();
  const parsed = searchSchema.safeParse(payload);
  if (!parsed.success) return { ok: true, hits: [] };
  const q = parsed.data.query.trim();

  try {
    const hits = await prisma.listing.findMany({
      where: {
        track: parsed.data.track,
        OR: [
          { title: { contains: q, mode: "insensitive" } },
          { company: { name: { contains: q, mode: "insensitive" } } },
        ],
      },
      select: {
        id: true,
        title: true,
        locations: true,
        finalScore: true,
        company: { select: { name: true } },
        application: { select: { id: true } },
      },
      orderBy: { finalScore: { sort: "desc", nulls: "last" } },
      take: 12,
    });

    return {
      ok: true,
      hits: hits.map((l) => ({
        listingId: l.id,
        company: l.company.name,
        title: l.title,
        location: l.locations.join(", "),
        score: l.finalScore,
        alreadyApplied: l.application !== null,
      })),
    };
  } catch (err) {
    return {
      ok: false,
      message: `Search failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
