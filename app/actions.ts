"use server";

import { z } from "zod";
import { requireSession } from "@/lib/auth-guard";
import { saveTrack } from "@/lib/track-setting";
import { TRACKS } from "@/lib/tracks";

/** Actions for what every page shares. */

export type TrackActionResult = { ok: true } | { ok: false; message: string };

const trackSchema = z.object({ track: z.enum(TRACKS) });

/**
 * Switches the app between internships and full-time roles. It doesn't refresh:
 * the switch (components/TrackSwitch.tsx) does, because on the listings page it
 * also has to leave the old side's filters behind.
 */
export async function setTrackAction(payload: unknown): Promise<TrackActionResult> {
  // Every Server Action is a public POST endpoint. proxy.ts already blocks
  // unauthenticated callers, but this does not rely on that: a matcher mistake
  // must cost a redirect, not the catalog.
  await requireSession();
  const parsed = trackSchema.safeParse(payload);
  if (!parsed.success) return { ok: false, message: "unknown track" };
  try {
    await saveTrack(parsed.data.track);
    return { ok: true };
  } catch (err) {
    return { ok: false, message: `Switching failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}
