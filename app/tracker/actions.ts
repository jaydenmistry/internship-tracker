"use server";

import { z } from "zod";
import { refresh } from "next/cache";
import { AppStatus } from "@/generated/prisma/enums";
import { MAX_NOTES } from "./state";
import { moveApplication, setApplicationNotes, setApplicationStatus } from "@/lib/applications/tracker";
import { requireSession } from "@/lib/auth-guard";
import { TRACKS } from "@/lib/tracks";
import {
  aftermathOf,
  MAX_WEEKLY_GOAL,
  saveWeeklyGoal,
  type StatusAftermath,
} from "@/lib/applications/progress";

/**
 * Mutations from /tracker. A Server Action is a public POST endpoint, so every
 * payload is validated with Zod first, and nothing throws across the boundary:
 * the client applied the change optimistically and needs a plain `ok: false`
 * to revert it (status) or keep the unsaved text (notes).
 */

export type TrackerActionResult = { ok: true } | { ok: false; message: string };
export type TrackerStatusResult = ({ ok: true } & StatusAftermath) | { ok: false; message: string };

const idSchema = z.string().min(1).max(100);

const statusSchema = z.object({
  applicationId: idSchema,
  status: z.enum(AppStatus),
});

const notesSchema = z.object({
  applicationId: idSchema,
  notes: z.string().max(MAX_NOTES, `notes are limited to ${MAX_NOTES} characters`),
});

function invalid(error: z.ZodError): { ok: false; message: string } {
  const issue = error.issues[0];
  return {
    ok: false,
    message: issue ? `${issue.path.join(".") || "payload"}: ${issue.message}` : "invalid payload",
  };
}

function failed(verb: string, err: unknown): { ok: false; message: string } {
  return { ok: false, message: `${verb} failed: ${err instanceof Error ? err.message : String(err)}` };
}

export async function setTrackerStatusAction(payload: unknown): Promise<TrackerStatusResult> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not the catalog.
  await requireSession();
  const parsed = statusSchema.safeParse(payload);
  if (!parsed.success) return invalid(parsed.error);
  try {
    await setApplicationStatus(parsed.data.applicationId, parsed.data.status);
  } catch (err) {
    return failed("status change", err);
  }
  // Totals, streak, the week's goal and any new badge, for the celebration.
  const aftermath = await aftermathOf(parsed.data.status, { applicationId: parsed.data.applicationId });
  // Re-render /tracker in the same round trip so the dashboard counts and the
  // server copy of the applications replace the optimistic overlay together.
  refresh();
  return { ok: true, ...aftermath };
}

export async function setTrackerNotesAction(payload: unknown): Promise<TrackerActionResult> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not the catalog.
  await requireSession();
  const parsed = notesSchema.safeParse(payload);
  if (!parsed.success) return invalid(parsed.error);
  try {
    await setApplicationNotes(parsed.data.applicationId, parsed.data.notes);
  } catch (err) {
    return failed("saving notes", err);
  }
  // No refresh: notes don't feed the dashboard, and the client already holds
  // the saved text. Skipping it keeps an in-progress edit elsewhere untouched.
  return { ok: true };
}

const moveSchema = z.object({ applicationId: idSchema, track: z.enum(TRACKS) });

/** Moves a hand-typed application between internships and full-time. */
export async function moveApplicationAction(payload: unknown): Promise<TrackerActionResult> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not the catalog.
  await requireSession();
  const parsed = moveSchema.safeParse(payload);
  if (!parsed.success) return invalid(parsed.error);
  try {
    await moveApplication(parsed.data.applicationId, parsed.data.track);
  } catch (err) {
    return failed("moving it", err);
  }
  refresh();
  return { ok: true };
}

const goalSchema = z.object({
  goal: z.number().int().min(1).max(MAX_WEEKLY_GOAL).nullable(),
});

/** The weekly application goal behind the sidebar ring; null turns it off. */
export async function setWeeklyGoalAction(payload: unknown): Promise<TrackerActionResult> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not the catalog.
  await requireSession();
  const parsed = goalSchema.safeParse(payload);
  if (!parsed.success) return invalid(parsed.error);
  try {
    await saveWeeklyGoal(parsed.data.goal);
  } catch (err) {
    return failed("saving the goal", err);
  }
  // The ring lives in the layout, and the tracker shows the goal too.
  refresh();
  return { ok: true };
}
