import { z } from "zod";
import { prisma } from "@/lib/db";
import { DEFAULT_TRACK, TRACKS, type Track } from "@/lib/tracks";

/**
 * Which side of the app is showing. Stored in `Setting` rather than a cookie,
 * so a phone and a laptop agree.
 */
export const TRACK_KEY = "app.track";

const Stored = z.object({ track: z.enum(TRACKS) });

export async function loadTrack(): Promise<Track> {
  const row = await prisma.setting.findUnique({ where: { key: TRACK_KEY } });
  const parsed = Stored.safeParse(row?.value);
  return parsed.success ? parsed.data.track : DEFAULT_TRACK;
}

export async function saveTrack(track: Track): Promise<void> {
  const value = { track };
  await prisma.setting.upsert({ where: { key: TRACK_KEY }, create: { key: TRACK_KEY, value }, update: { value } });
}
