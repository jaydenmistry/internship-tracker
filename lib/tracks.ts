import type { Track } from "@/generated/prisma/enums";

/**
 * The two searches the app keeps side by side. Every listing and application
 * is on one track; the switch in the sidebar picks which one is on screen.
 * Pure, so the client, the engine and the adapters can all use it. The stored
 * choice is lib/track-setting.ts.
 */

export type { Track };

export const TRACKS = ["INTERNSHIP", "FULL_TIME"] as const satisfies readonly Track[];
export const DEFAULT_TRACK: Track = "INTERNSHIP";

export const TRACK_LABELS: Record<Track, string> = {
  INTERNSHIP: "Internships",
  FULL_TIME: "Full-time",
};

export function otherTrack(track: Track): Track {
  return track === "INTERNSHIP" ? "FULL_TIME" : "INTERNSHIP";
}

/** One from each track in turn, each in the order given, so neither waits out the other's whole list. */
export function takingTurns<T extends { track: Track }>(items: readonly T[]): T[] {
  const queues = TRACKS.map((track) => items.filter((item) => item.track === track));
  const longest = Math.max(...queues.map((q) => q.length));
  return Array.from({ length: longest }, (_, i) => queues.flatMap((q) => q.slice(i, i + 1))).flat();
}

/** "International", "Internal Tools" and "Internationalization" must not match. */
export const INTERN_RE = /\b(?:intern|interns|internship|internships|co-?op)\b/i;

/** Titles that say outright the role is for people just out of school. */
export const NEW_GRAD_RE =
  /\bnew[-\s]+(?:(?:college|university)[-\s]+)?grad(?:uate)?s?\b|\b(?:college|university|campus|recent)[-\s]+(?:grad(?:uate)?s?|hires?)\b|\bncg\b|\bearly[-\s]+(?:in[-\s]+)?career\b|\bentry[-\s]+level\b/i;

/**
 * The track a posting belongs on. What its title says beats the kind of list
 * it came from: internship lists carry the odd new-grad role, and the other way
 * round. A title that names both is an internship.
 */
export function trackOf(title: string, fallback: Track): Track {
  if (INTERN_RE.test(title)) return "INTERNSHIP";
  return NEW_GRAD_RE.test(title) ? "FULL_TIME" : fallback;
}
